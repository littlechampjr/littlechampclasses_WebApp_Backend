import { Router } from "express";
import mongoose from "mongoose";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { ClassSession } from "../models/ClassSession.js";
import { Enrollment } from "../models/Enrollment.js";
import { TestAttempt } from "../models/TestAttempt.js";
import { livekitClientUrl, mintToken, setStudentCanSpeak } from "./config.js";
import { currentUser, handle, perUserLimit } from "./http.js";
import { LiveAttendance, LiveClass, LiveHand, LivePollAnswer } from "./models.js";
import {
  HttpError,
  activePoll,
  addMessage,
  answerPoll,
  batchLeaderboard,
  broadcast,
  leaderboard,
  loadPoll,
  loadSession,
  openHands,
  phaseOf,
  pollDto,
  pollResult,
  recentMessages,
} from "./service.js";

export const liveRouter = Router();
liveRouter.use(requireAuth, perUserLimit(240, 60_000));

const HEARTBEAT_MAX_GAP_SEC = 90;

/** Loads the class and proves this learner has paid access to its batch and was not removed. */
async function loadForLearner(sessionId: string | undefined, userId: string) {
  const loaded = await loadSession(sessionId);
  const enrolled = await Enrollment.exists({ user: userId, batch: loaded.session.batch, status: "active" });
  if (!enrolled) throw new HttpError(403, "You are not enrolled in this class");
  if (loaded.live?.removedUsers?.some((u) => String(u) === userId)) {
    throw new HttpError(403, "The teacher has removed you from this class");
  }
  return { ...loaded, phase: phaseOf(loaded.session, loaded.live) };
}

async function loadLive(sessionId: string | undefined, userId: string) {
  const loaded = await loadForLearner(sessionId, userId);
  if (loaded.phase !== "live") throw new HttpError(409, "This class is not live right now");
  return loaded;
}

const displayName = (u: { childName?: string | null }) => u.childName?.trim() || "Learner";

/** Live state for classes the schedule API already returned: `?ids=a,b,c`. */
liveRouter.get(
  "/status",
  handle(async (req, res) => {
    const userId = req.userId!;
    const ids = String(req.query.ids ?? "")
      .split(",")
      .filter((id) => mongoose.isValidObjectId(id))
      .slice(0, 100);
    const sessions = await ClassSession.find({ _id: { $in: ids } }).lean();
    const enrollments = await Enrollment.find({ user: userId, status: "active" }).select("batch").lean();
    const mine = new Set(enrollments.map((e) => String(e.batch)));
    const allowed = sessions.filter((s) => mine.has(String(s.batch)));
    const allowedIds = allowed.map((s) => s._id);
    const [lives, attendance] = await Promise.all([
      LiveClass.find({ session: { $in: allowedIds } }).lean(),
      LiveAttendance.find({ session: { $in: allowedIds }, user: userId }).lean(),
    ]);
    const liveBy = new Map(lives.map((l) => [String(l.session), l]));
    const attBy = new Map(attendance.map((a) => [String(a.session), a]));
    res.json({
      statuses: Object.fromEntries(
        allowed.map((s) => {
          const id = s._id.toString();
          const live = liveBy.get(id);
          const att = attBy.get(id);
          return [
            id,
            {
              phase: phaseOf(s, live),
              recordingUrl: live?.recordingUrl ?? "",
              attachments: (live?.attachments ?? []).map((a) => ({ title: a.title ?? "", url: a.url ?? "" })),
              attended: Boolean(att),
              rating: att?.rating ?? null,
            },
          ];
        }),
      ),
    });
  }),
);

/**
 * Enter a class. Before the teacher starts, returns `connection: null` and the app waits in the
 * lobby and asks again; it never has to guess from its own clock.
 */
liveRouter.post(
  "/sessions/:id/join",
  handle(async (req, res) => {
    const userId = req.userId!;
    const { session, live, phase } = await loadForLearner(req.params.id, userId);
    const user = await currentUser(req);
    const info = {
      id: session._id.toString(),
      title: session.title,
      subject: session.subject,
      teacherName: session.teacherName,
      startsAt: session.startsAt.toISOString(),
      durationMinutes: session.durationMinutes,
    };
    if (phase !== "live") {
      res.json({ phase, session: info, connection: null });
      return;
    }
    const hand = await LiveHand.findOne({ session: session._id, user: userId }).lean();
    const token = await mintToken({
      sessionId: info.id,
      identity: userId,
      name: displayName(user),
      role: "student",
      canSpeak: hand?.status === "speaking",
      ttlSeconds: (session.durationMinutes + 60) * 60,
    });
    const now = new Date();
    await LiveAttendance.updateOne(
      { session: session._id, user: userId },
      { $setOnInsert: { firstJoinedAt: now, secondsPresent: 0 }, $set: { lastSeenAt: now } },
      { upsert: true },
    );
    res.json({
      phase,
      session: info,
      connection: { url: livekitClientUrl(), token },
      chatEnabled: live?.chatEnabled ?? true,
    });
  }),
);

/** Full snapshot, read on join and after every reconnect. */
liveRouter.get(
  "/sessions/:id/state",
  handle(async (req, res) => {
    const userId = req.userId!;
    const { session, live, phase } = await loadForLearner(req.params.id, userId);
    const id = session._id.toString();
    const [messages, hands, poll] = await Promise.all([recentMessages(id), openHands(id), activePoll(id)]);
    const answered = poll ? await LivePollAnswer.exists({ poll: poll._id, user: userId }) : null;
    res.json({
      phase,
      chatEnabled: live?.chatEnabled ?? true,
      messages,
      hands,
      poll: poll ? { ...pollDto(poll), answered: Boolean(answered) } : null,
    });
  }),
);

liveRouter.post(
  "/sessions/:id/heartbeat",
  handle(async (req, res) => {
    const userId = req.userId!;
    const { session, phase } = await loadForLearner(req.params.id, userId);
    const att = await LiveAttendance.findOne({ session: session._id, user: userId });
    if (att && phase === "live") {
      const now = new Date();
      const gap = (now.getTime() - att.lastSeenAt.getTime()) / 1000;
      // A longer gap means the learner was away, so that time is not counted.
      if (gap <= HEARTBEAT_MAX_GAP_SEC) att.secondsPresent += Math.round(gap);
      att.lastSeenAt = now;
      await att.save();
    }
    res.json({ phase });
  }),
);

/** Keeps children from sharing contact details or links in the group chat. */
function unsafeChatReason(text: string): string | null {
  if (/(https?:\/\/|www\.|\b[\w-]+\.(com|in|net|org|me|io)\b)/i.test(text)) return "Links are not allowed in class chat";
  if (/(?:\d[\s\-.]*){10,}/.test(text)) return "Please do not share phone numbers in class chat";
  return null;
}

const messageSchema = z.object({ text: z.string().trim().min(1).max(300) });

liveRouter.post(
  "/sessions/:id/messages",
  perUserLimit(20, 60_000),
  handle(async (req, res) => {
    const parsed = messageSchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "Type a message of up to 300 characters");
    const { session, live } = await loadLive(req.params.id, req.userId!);
    if (live && !live.chatEnabled) throw new HttpError(403, "The teacher has paused the chat");
    const unsafe = unsafeChatReason(parsed.data.text);
    if (unsafe) throw new HttpError(400, unsafe);
    const user = await currentUser(req);
    const message = await addMessage({
      sessionId: session._id.toString(),
      userId: req.userId!,
      name: displayName(user),
      role: "student",
      text: parsed.data.text,
    });
    res.status(201).json({ message });
  }),
);

const handSchema = z.object({ raised: z.boolean() });

liveRouter.post(
  "/sessions/:id/hand",
  perUserLimit(30, 60_000),
  handle(async (req, res) => {
    const parsed = handSchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "raised must be true or false");
    const userId = req.userId!;
    const { session } = await loadLive(req.params.id, userId);
    const id = session._id.toString();
    const name = displayName(await currentUser(req));
    const before = await LiveHand.findOne({ session: session._id, user: userId }).lean();
    if (parsed.data.raised && before && before.status !== "lowered") {
      res.json({ status: before.status });
      return;
    }
    if (!parsed.data.raised && before?.status === "speaking") {
      await setStudentCanSpeak(id, userId, false).catch((e) => console.error("[live] revoke mic", e));
    }
    const status = parsed.data.raised ? ("raised" as const) : ("lowered" as const);
    await LiveHand.updateOne(
      { session: session._id, user: userId },
      status === "raised"
        ? { $set: { name, status, raisedAt: new Date() } }
        : { $set: { name, status }, $setOnInsert: { raisedAt: new Date() } },
      { upsert: true },
    );
    await broadcast(id, { type: "hand", userId, name, status });
    res.json({ status });
  }),
);

const answerSchema = z.object({ optionIndex: z.number().int().min(0).max(9) });

liveRouter.post(
  "/sessions/:id/polls/:pollId/answer",
  handle(async (req, res) => {
    const parsed = answerSchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "Choose an option");
    const { session } = await loadLive(req.params.id, req.userId!);
    const user = await currentUser(req);
    const { timeMs } = await answerPoll({
      sessionId: session._id.toString(),
      pollId: req.params.pollId,
      userId: req.userId!,
      name: displayName(user),
      optionIndex: parsed.data.optionIndex,
    });
    res.status(201).json({ ok: true, timeMs });
  }),
);

liveRouter.get(
  "/sessions/:id/polls/:pollId/result",
  handle(async (req, res) => {
    const { session } = await loadForLearner(req.params.id, req.userId!);
    const poll = await loadPoll(session._id.toString(), req.params.pollId);
    res.json(await pollResult(poll, req.userId!));
  }),
);

liveRouter.get(
  "/sessions/:id/leaderboard",
  handle(async (req, res) => {
    const { session } = await loadForLearner(req.params.id, req.userId!);
    res.json(await leaderboard(session._id.toString(), req.userId!));
  }),
);

/** Best in quizzes across the batch's classes: `?days=7` or `?days=30`. */
liveRouter.get(
  "/batches/:batchId/leaderboard",
  handle(async (req, res) => {
    const { batchId } = req.params;
    if (!mongoose.isValidObjectId(batchId)) throw new HttpError(400, "Invalid batch");
    if (!(await Enrollment.exists({ user: req.userId, batch: batchId, status: "active" }))) {
      throw new HttpError(403, "You are not enrolled in this batch");
    }
    res.json(await batchLeaderboard(batchId, req.query.days === "30" ? 30 : 7, req.userId!));
  }),
);

const ratingSchema = z.object({ stars: z.number().int().min(1).max(5) });

liveRouter.post(
  "/sessions/:id/rating",
  handle(async (req, res) => {
    const parsed = ratingSchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "Choose 1 to 5 stars");
    const { session } = await loadForLearner(req.params.id, req.userId!);
    const r = await LiveAttendance.updateOne(
      { session: session._id, user: req.userId },
      { $set: { rating: parsed.data.stars } },
    );
    if (r.matchedCount === 0) throw new HttpError(403, "You can rate a class after attending it");
    res.json({ ok: true });
  }),
);

/** Numbers behind the parent-facing progress card. */
liveRouter.get(
  "/progress",
  handle(async (req, res) => {
    const userId = new mongoose.Types.ObjectId(req.userId!);
    const batches = await Enrollment.find({ user: userId, status: "active" }).distinct("batch");
    const sessions = await ClassSession.find({ batch: { $in: batches }, startsAt: { $lte: new Date() } })
      .select("_id")
      .lean();
    const held = await LiveClass.find({
      session: { $in: sessions.map((s) => s._id) },
      status: { $in: ["live", "ended"] },
    }).distinct("session");
    const [attendance, answers, correct, tests] = await Promise.all([
      LiveAttendance.find({ user: userId, session: { $in: held } }).select("secondsPresent").lean(),
      LivePollAnswer.countDocuments({ user: userId }),
      LivePollAnswer.countDocuments({ user: userId, correct: true }),
      TestAttempt.find({ user: userId, status: "submitted" }).select("result.accuracyPct").lean(),
    ]);
    const testPct = tests.map((t) => t.result?.accuracyPct ?? 0);
    res.json({
      classesHeld: held.length,
      classesAttended: attendance.length,
      minutesLearned: Math.round(attendance.reduce((n, a) => n + a.secondsPresent, 0) / 60),
      pollsAnswered: answers,
      pollsCorrect: correct,
      testsTaken: testPct.length,
      averageTestAccuracyPct: testPct.length
        ? Math.round(testPct.reduce((a, b) => a + b, 0) / testPct.length)
        : null,
    });
  }),
);
