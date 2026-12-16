import { z } from "zod";
import { ClassSession } from "../models/ClassSession.js";
import { roomName, rooms } from "./config.js";
import { LiveClass, LiveHand, LiveMessage, LivePoll } from "./models.js";
import { HttpError, broadcast } from "./service.js";

/** What a teacher can do in their own class and an admin in any class. Callers check access first. */

const isId = (v: string | undefined): v is string => /^[a-f\d]{24}$/i.test(v ?? "");

export async function endClass(sessionId: string) {
  const now = new Date();
  await LiveClass.updateOne({ session: sessionId }, { $set: { status: "ended", endedAt: now } });
  await LivePoll.updateMany({ session: sessionId, endsAt: { $gt: now } }, { $set: { endsAt: now } });
  await LiveHand.updateMany({ session: sessionId }, { $set: { status: "lowered" } });
  await broadcast(sessionId, { type: "ended" });
  await rooms()
    .deleteRoom(roomName(sessionId))
    .catch((e) => console.error("[live] deleteRoom", e));
}

export async function removeStudent(sessionId: string, userId: string | undefined) {
  if (!isId(userId)) throw new HttpError(400, "Invalid student");
  await LiveClass.updateOne({ session: sessionId }, { $addToSet: { removedUsers: userId } });
  await LiveHand.updateOne({ session: sessionId, user: userId }, { $set: { status: "lowered" } });
  await rooms()
    .removeParticipant(roomName(sessionId), userId)
    .catch((e) => console.error("[live] removeParticipant", e));
}

export async function allowStudentBack(sessionId: string, userId: string | undefined) {
  if (!isId(userId)) throw new HttpError(400, "Invalid student");
  await LiveClass.updateOne({ session: sessionId }, { $pull: { removedUsers: userId } });
}

export async function deleteMessage(sessionId: string, messageId: string | undefined) {
  if (!isId(messageId)) throw new HttpError(400, "Invalid message");
  await LiveMessage.updateOne({ _id: messageId, session: sessionId }, { $set: { deletedAt: new Date() } });
  await broadcast(sessionId, { type: "chat_deleted", messageId });
}

export async function changeSettings(sessionId: string, body: unknown) {
  const parsed = z.object({ chatEnabled: z.boolean() }).safeParse(body);
  if (!parsed.success) throw new HttpError(400, "chatEnabled must be true or false");
  await LiveClass.updateOne({ session: sessionId }, { $set: parsed.data });
  await broadcast(sessionId, { type: "settings", ...parsed.data });
  return parsed.data;
}

const httpsUrl = z.string().trim().url().max(1000).startsWith("https://");
const materialsSchema = z.object({
  recordingUrl: z.union([z.literal(""), httpsUrl]),
  attachments: z.array(z.object({ title: z.string().trim().min(1).max(120), url: httpsUrl })).max(10),
});

export async function saveMaterials(sessionId: string, body: unknown) {
  const parsed = materialsSchema.safeParse(body);
  if (!parsed.success) throw new HttpError(400, "Each item needs a title and an https:// link");
  await LiveClass.updateOne({ session: sessionId }, { $set: parsed.data }, { upsert: true });
  await ClassSession.updateOne({ _id: sessionId }, { $set: { hasAttachments: parsed.data.attachments.length > 0 } });
}
