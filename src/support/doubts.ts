import mongoose from "mongoose";
import { z } from "zod";
import { HttpError } from "../live/service.js";
import { Doubt } from "./models.js";

type Row = {
  _id: mongoose.Types.ObjectId;
  subject: string;
  text: string;
  answer: string;
  answeredBy: string;
  answeredAt?: Date | null;
  createdAt: Date;
  user?: { childName?: string; childGrade?: number | null } | unknown;
};

export const doubtDto = (d: Row) => ({
  id: d._id.toString(),
  subject: d.subject,
  text: d.text,
  answer: d.answer,
  answeredBy: d.answeredBy,
  answeredAt: d.answeredAt?.toISOString() ?? null,
  askedAt: d.createdAt.toISOString(),
});

/** For staff: who asked, without the parent's phone number. */
export async function doubtQueue(answered: boolean) {
  const rows = await Doubt.find({ answeredAt: answered ? { $ne: null } : null })
    .populate<{ user: { childName?: string; childGrade?: number | null } | null }>("user", "childName childGrade")
    .sort(answered ? { answeredAt: -1 } : { createdAt: 1 })
    .limit(100)
    .lean();
  return rows.map((d) => ({ ...doubtDto(d), student: d.user?.childName || "Student", grade: d.user?.childGrade ?? null }));
}

export async function answerDoubt(id: string | undefined, body: unknown, answeredBy: string) {
  const parsed = z.object({ answer: z.string().trim().min(1).max(2000) }).safeParse(body);
  if (!parsed.success) throw new HttpError(400, "Type an answer of up to 2000 characters");
  if (!mongoose.isValidObjectId(id)) throw new HttpError(400, "Invalid question");
  const r = await Doubt.updateOne({ _id: id }, { $set: { answer: parsed.data.answer, answeredBy, answeredAt: new Date() } });
  if (r.matchedCount === 0) throw new HttpError(404, "Question not found");
}
