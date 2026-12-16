import { DataPacket_Kind } from "livekit-server-sdk";
import mongoose from "mongoose";
import { ClassSession, type ClassSessionDoc } from "../models/ClassSession.js";
import { LIVEKIT_TOPIC, roomName, rooms } from "./config.js";
import {
  LiveClass,
  LiveHand,
  LiveMessage,
  LivePoll,
  LivePollAnswer,
  type LiveClassDoc,
  type LivePollDoc,
} from "./models.js";

/** Students may wait in the lobby this long before the scheduled time. */
const LOBBY_OPENS_MS = 10 * 60 * 1000;
/** A class nobody started, or forgot to end, stops showing as joinable after this. */
const OVERRUN_MS = 60 * 60 * 1000;
/** Allows for network delay on answers submitted in the last second. */
const ANSWER_GRACE_MS = 1500;

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export type LivePhase = "upcoming" | "lobby" | "live" | "ended";

export function phaseOf(
  session: Pick<ClassSessionDoc, "startsAt" | "durationMinutes">,
  live: Pick<LiveClassDoc, "status" | "startedAt"> | null | undefined,
  now = Date.now(),
): LivePhase {
  const starts = session.startsAt.getTime();
  const lengthMs = session.durationMinutes * 60_000;
  if (live?.status === "ended") return "ended";
  if (live?.status === "live") {
    // The teacher being live always wins over the timetable: early and late starts are joinable.
    const from = Math.max(starts, live.startedAt?.getTime() ?? starts);
    return now > from + lengthMs + OVERRUN_MS ? "ended" : "live";
  }
  if (now > starts + lengthMs + OVERRUN_MS) return "ended";
  return now >= starts - LOBBY_OPENS_MS ? "lobby" : "upcoming";
}

export async function loadSession(id: string | undefined) {
  if (!id || !mongoose.isValidObjectId(id)) throw new HttpError(400, "Invalid class id");
  const session = await ClassSession.findById(id).lean();
  if (!session) throw new HttpError(404, "Class not found");
  const live = await LiveClass.findOne({ session: session._id }).lean();
  return { session: session as ClassSessionDoc, live: live as LiveClassDoc | null };
}

export type ClassEvent =
  | { type: "chat"; message: MessageDto }
  | { type: "chat_deleted"; messageId: string }
  | { type: "hand"; userId: string; name: string; status: "raised" | "speaking" | "lowered" }
  | { type: "poll_started"; poll: PollDto }
  | { type: "poll_closed"; pollId: string }
  | { type: "settings"; chatEnabled: boolean }
  | { type: "ended" };

/**
 * Best effort: the database is the source of truth and clients re-read `/state` after reconnecting,
 * so a failed broadcast must not fail the request that caused it.
 */
export async function broadcast(sessionId: string, event: ClassEvent): Promise<void> {
  try {
    await rooms().sendData(
      roomName(sessionId),
      new TextEncoder().encode(JSON.stringify(event)),
      DataPacket_Kind.RELIABLE,
      { topic: LIVEKIT_TOPIC },
    );
  } catch (err) {
    console.error("[live] broadcast failed", event.type, err);
  }
}

export type MessageDto = {
  id: string;
  userId: string;
  name: string;
  role: "teacher" | "student";
  text: string;
  at: string;
};

export async function addMessage(p: {
  sessionId: string;
  userId: string;
  name: string;
  role: "teacher" | "student";
  text: string;
}): Promise<MessageDto> {
  const m = await LiveMessage.create({
    session: p.sessionId,
    user: p.userId,
    name: p.name,
    role: p.role,
    text: p.text,
  });
  const dto: MessageDto = {
    id: m._id.toString(),
    userId: p.userId,
    name: p.name,
    role: p.role,
    text: p.text,
    at: m.createdAt.toISOString(),
  };
  await broadcast(p.sessionId, { type: "chat", message: dto });
  return dto;
}

export async function recentMessages(sessionId: string): Promise<MessageDto[]> {
  const rows = await LiveMessage.find({ session: sessionId, deletedAt: null }).sort({ createdAt: -1 }).limit(80).lean();
  return rows.reverse().map((m) => ({
    id: m._id.toString(),
    userId: String(m.user),
    name: m.name,
    role: m.role,
    text: m.text,
    at: m.createdAt.toISOString(),
  }));
}

export async function openHands(sessionId: string) {
  const rows = await LiveHand.find({ session: sessionId, status: { $ne: "lowered" } }).sort({ raisedAt: 1 }).lean();
  return rows.map((h) => ({ userId: String(h.user), name: h.name, status: h.status }));
}

/** What students may see while a poll is open. Never includes the correct option. */
export type PollDto = {
  id: string;
  question: string;
  options: string[];
  durationSec: number;
  /** Relative, so a wrong clock on the phone does not break the countdown. */
  remainingMs: number;
};

export function pollDto(p: LivePollDoc): PollDto {
  return {
    id: p._id.toString(),
    question: p.question,
    options: p.options,
    durationSec: p.durationSec,
    remainingMs: Math.max(0, p.endsAt.getTime() - Date.now()),
  };
}

export async function activePoll(sessionId: string): Promise<LivePollDoc | null> {
  return (await LivePoll.findOne({ session: sessionId, endsAt: { $gt: new Date() } })
    .sort({ startedAt: -1 })
    .lean()) as LivePollDoc | null;
}

export async function loadPoll(sessionId: string, pollId: string | undefined): Promise<LivePollDoc> {
  if (!pollId || !mongoose.isValidObjectId(pollId)) throw new HttpError(400, "Invalid poll id");
  const poll = (await LivePoll.findOne({ _id: pollId, session: sessionId }).lean()) as LivePollDoc | null;
  if (!poll) throw new HttpError(404, "Poll not found");
  return poll;
}

export async function answerPoll(p: {
  sessionId: string;
  pollId: string | undefined;
  userId: string;
  name: string;
  optionIndex: number;
}): Promise<{ timeMs: number }> {
  const poll = await loadPoll(p.sessionId, p.pollId);
  const now = Date.now();
  if (now > poll.endsAt.getTime() + ANSWER_GRACE_MS) throw new HttpError(409, "Time is up for this question");
  if (p.optionIndex >= poll.options.length) throw new HttpError(400, "Invalid option");
  const timeMs = Math.min(now - poll.startedAt.getTime(), poll.durationSec * 1000);
  try {
    await LivePollAnswer.create({
      session: p.sessionId,
      poll: poll._id,
      user: p.userId,
      name: p.name,
      optionIndex: p.optionIndex,
      correct: p.optionIndex === poll.correctIndex,
      timeMs,
    });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new HttpError(409, "You have already answered");
    throw err;
  }
  return { timeMs };
}

export const isPollFinal = (poll: Pick<LivePollDoc, "endsAt">) => Date.now() >= poll.endsAt.getTime() + ANSWER_GRACE_MS;

export async function pollResult(poll: LivePollDoc, userId: string) {
  // Late answers inside the grace window still count, so results are only final after it.
  if (!isPollFinal(poll)) throw new HttpError(409, "This question is still open");
  const answers = await LivePollAnswer.find({ poll: poll._id }).sort({ timeMs: 1, _id: 1 }).lean();
  const correct = answers.filter((a) => a.correct);
  const toRow = (a: (typeof answers)[number], i: number) => ({
    rank: i + 1,
    userId: String(a.user),
    name: a.name,
    timeMs: a.timeMs,
  });
  const mine = answers.find((a) => String(a.user) === userId);
  const myRank = correct.findIndex((a) => String(a.user) === userId);
  return {
    pollId: poll._id.toString(),
    question: poll.question,
    options: poll.options,
    correctIndex: poll.correctIndex,
    counts: poll.options.map((_, i) => answers.filter((a) => a.optionIndex === i).length),
    fastest: correct.slice(0, 5).map(toRow),
    me: mine
      ? {
          optionIndex: mine.optionIndex,
          correct: mine.correct,
          timeMs: mine.timeMs,
          rank: myRank >= 0 ? myRank + 1 : null,
        }
      : null,
  };
}

/** One class. `userId` is the learner asking, so their own row can be shown below the top 20. */
export async function leaderboard(sessionId: string, userId: string | null) {
  return rankAnswers({ session: sessionId }, userId);
}

/** Every class of a batch from the last `days` days. */
export async function batchLeaderboard(batchId: unknown, days: number, userId: string | null) {
  const since = new Date(Date.now() - days * 864e5);
  const sessions = await ClassSession.find({ batch: batchId, startsAt: { $gte: since } }).distinct("_id");
  return rankAnswers({ session: { $in: sessions } }, userId);
}

/** Most correct first; ties go to the faster average. */
async function rankAnswers(scope: Record<string, unknown>, userId: string | null) {
  // Closed polls only: counting the open one would reveal whether an answer was right.
  const closed = await LivePoll.find({
    ...scope,
    endsAt: { $lte: new Date(Date.now() - ANSWER_GRACE_MS) },
  })
    .select("_id")
    .lean();
  const rows = await LivePollAnswer.aggregate<{
    _id: mongoose.Types.ObjectId;
    name: string;
    attempted: number;
    correct: number;
    avgTimeMs: number;
  }>([
    { $match: { poll: { $in: closed.map((p) => p._id) } } },
    {
      $group: {
        _id: "$user",
        name: { $last: "$name" },
        attempted: { $sum: 1 },
        correct: { $sum: { $cond: ["$correct", 1, 0] } },
        avgTimeMs: { $avg: "$timeMs" },
      },
    },
    { $sort: { correct: -1, avgTimeMs: 1, _id: 1 } },
  ]);
  const ranked = rows.map((r, i) => ({
    rank: i + 1,
    userId: r._id.toString(),
    name: r.name,
    attempted: r.attempted,
    correct: r.correct,
    avgTimeMs: Math.round(r.avgTimeMs),
  }));
  return {
    totalPolls: closed.length,
    top: ranked.slice(0, 20),
    me: ranked.find((r) => r.userId === userId) ?? null,
  };
}
