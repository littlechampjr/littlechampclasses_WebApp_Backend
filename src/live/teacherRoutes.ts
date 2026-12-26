import { addDays } from "date-fns";
import { Router, type Request } from "express";
import { teachHomeworkRouter } from "../teach/homework.js";
import { teachPanelRouter } from "../teach/routes.js";
import { canHost, requireTeacher, scopeOf } from "../teach/scope.js";
import { teachTestsRouter } from "../teach/tests.js";
import { teachUploadsRouter } from "../teach/uploads.js";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { ClassSession } from "../models/ClassSession.js";
import { CourseBatch } from "../models/CourseBatch.js";
import { changeSettings, deleteMessage, endClass, removeStudent, saveMaterials } from "./actions.js";
import { livekitClientUrl, mintToken, roomName, rooms, setStudentCanSpeak } from "./config.js";
import { handle, perUserLimit } from "./http.js";
import { LiveAttendance, LiveClass, LiveHand, LivePoll, LivePollAnswer } from "./models.js";
import { classReport } from "./report.js";
import {
  HttpError,
  activePoll,
  addMessage,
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

export const teachRouter = Router();
teachRouter.use(requireAuth, perUserLimit(400, 60_000));

export { canHost, requireTeacher };

// The teacher panel: dashboard, courses, students, homework, tests and uploads. Same sign-in and limit.
teachRouter.use(teachPanelRouter);
teachRouter.use("/homework", teachHomeworkRouter);
teachRouter.use("/tests", teachTestsRouter);
teachRouter.use("/uploads", teachUploadsRouter);

export async function loadForHost(req: Request) {
  const me = await requireTeacher(req);
  const loaded = await loadSession(req.params.id);
  if (!canHost(me, loaded.session, loaded.live)) throw new HttpError(403, "This class is assigned to another teacher");
  if (!loaded.session.teacher && !(await scopeOf(me)).hasBatch(loaded.session.batch)) {
    throw new HttpError(403, "This class belongs to a course you do not teach");
  }
  return { me, ...loaded, id: loaded.session._id.toString(), phase: phaseOf(loaded.session, loaded.live) };
}

async function loadLiveForHost(req: Request) {
  const loaded = await loadForHost(req);
  if (loaded.phase !== "live") throw new HttpError(409, "Start the class first");
  return loaded;
}

teachRouter.get(
  "/me",
  handle(async (req, res) => {
    const me = await requireTeacher(req);
    res.json({ name: me.name, imageUrl: me.imageUrl });
  }),
);

teachRouter.get(
  "/batches",
  handle(async (req, res) => {
    const scope = await scopeOf(await requireTeacher(req));
    const rows = await CourseBatch.find({ _id: { $in: scope.batchIds }, isActive: true, endsAt: { $gte: new Date() } })
      .populate<{ course: { title: string; marketingTitle?: string } | null }>("course", "title marketingTitle")
      .sort({ startsAt: 1 })
      .lean();
    res.json({
      batches: rows.map((b) => ({
        id: b._id.toString(),
        label: `${b.course?.marketingTitle || b.course?.title || "Program"} · Batch ${b.code}`,
      })),
    });
  }),
);

teachRouter.get(
  "/sessions",
  handle(async (req, res) => {
    const me = await requireTeacher(req);
    const scope = await scopeOf(me);
    const now = new Date();
    const sessions = await ClassSession.find({ startsAt: { $gte: addDays(now, -7), $lt: addDays(now, 21) } })
      .sort({ startsAt: 1 })
      .limit(300)
      .lean();
    const lives = await LiveClass.find({ session: { $in: sessions.map((s) => s._id) } }).lean();
    const liveBy = new Map(lives.map((l) => [String(l.session), l]));
    res.json({
      sessions: sessions
        .filter((s) => canHost(me, s, liveBy.get(s._id.toString())) && (s.teacher || scope.hasBatch(s.batch)))
        .map((s) => {
          const live = liveBy.get(s._id.toString());
          return {
            id: s._id.toString(),
            batchId: String(s.batch),
            title: s.title,
            subject: s.subject,
            teacherName: s.teacherName,
            startsAt: s.startsAt.toISOString(),
            durationMinutes: s.durationMinutes,
            phase: phaseOf(s, live),
            recordingUrl: live?.recordingUrl ?? "",
            attachments: (live?.attachments ?? []).map((a) => ({ title: a.title ?? "", url: a.url ?? "" })),
          };
        }),
    });
  }),
);

const createSchema = z.object({
  batchId: z.string().regex(/^[a-f\d]{24}$/i),
  title: z.string().trim().min(1).max(160),
  subject: z.string().trim().min(1).max(60),
  startsAt: z.string().datetime({ offset: true }),
  durationMinutes: z.number().int().min(10).max(240),
});

teachRouter.post(
  "/sessions",
  handle(async (req, res) => {
    const me = await requireTeacher(req);
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "Fill in batch, title, subject, time and duration (10–240 min)");
    const batch = await CourseBatch.exists({ _id: parsed.data.batchId, isActive: true });
    if (!batch) throw new HttpError(404, "Batch not found");
    if (!(await scopeOf(me)).hasBatch(parsed.data.batchId)) throw new HttpError(403, "You can only schedule classes for your own courses");
    const session = await ClassSession.create({
      batch: parsed.data.batchId,
      title: parsed.data.title,
      subject: parsed.data.subject,
      startsAt: new Date(parsed.data.startsAt),
      durationMinutes: parsed.data.durationMinutes,
      teacher: me.teacherId,
      teacherName: me.name,
      teacherImageUrl: me.imageUrl,
    });
    res.status(201).json({ id: session._id.toString() });
  }),
);

/** A class can be changed or cancelled until it starts. */
async function loadUnstarted(req: Request) {
  const loaded = await loadForHost(req);
  if (loaded.live?.status === "live" || loaded.phase === "live" || loaded.phase === "ended") {
    throw new HttpError(409, "This class has already started");
  }
  return loaded;
}

teachRouter.patch(
  "/sessions/:id",
  handle(async (req, res) => {
    const parsed = createSchema.omit({ batchId: true }).safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "Fill in title, subject, time and duration (10–240 min)");
    const { session } = await loadUnstarted(req);
    await ClassSession.updateOne(
      { _id: session._id },
      { $set: { ...parsed.data, startsAt: new Date(parsed.data.startsAt) } },
    );
    res.json({ ok: true });
  }),
);

teachRouter.delete(
  "/sessions/:id",
  handle(async (req, res) => {
    const { session } = await loadUnstarted(req);
    await ClassSession.deleteOne({ _id: session._id });
    await LiveClass.deleteOne({ session: session._id });
    res.json({ ok: true });
  }),
);

/** Who came, for how long, how they did in polls and what they thought of the class. */
teachRouter.get(
  "/sessions/:id/report",
  handle(async (req, res) => {
    const { session } = await loadForHost(req);
    res.json(await classReport(session));
  }),
);

/** Notes, worksheets and the recording link shown on the class card. */
teachRouter.put(
  "/sessions/:id/materials",
  handle(async (req, res) => {
    const { id } = await loadForHost(req);
    await saveMaterials(id, req.body);
    res.json({ ok: true });
  }),
);

/** Goes live, or rejoins a class this teacher already started. */
teachRouter.post(
  "/sessions/:id/start",
  handle(async (req, res) => {
    const { me, session, live, id, phase } = await loadForHost(req);
    if (phase === "ended") throw new HttpError(409, "This class has already ended");
    await rooms().createRoom({ name: roomName(id), emptyTimeout: 15 * 60, departureTimeout: 5 * 60 });
    if (live?.status !== "live") {
      await LiveClass.updateOne(
        { session: session._id },
        { $set: { status: "live", startedAt: new Date(), teacher: me.userId } },
        { upsert: true },
      );
    }
    const token = await mintToken({
      sessionId: id,
      // Prefixed, so a teacher can also open the class as a learner on the same number.
      identity: `teacher_${me.userId}`,
      name: me.name,
      role: "teacher",
      canSpeak: true,
      ttlSeconds: (session.durationMinutes + 60) * 60,
    });
    res.json({ connection: { url: livekitClientUrl(), token }, title: session.title });
  }),
);

teachRouter.post(
  "/sessions/:id/end",
  handle(async (req, res) => {
    const { id } = await loadLiveForHost(req);
    await endClass(id);
    res.json({ ok: true });
  }),
);

teachRouter.get(
  "/sessions/:id/state",
  handle(async (req, res) => {
    const { live, id, phase, session, me } = await loadForHost(req);
    const [messages, hands, poll, attended, board] = await Promise.all([
      recentMessages(id),
      openHands(id),
      activePoll(id),
      LiveAttendance.countDocuments({ session: session._id }),
      leaderboard(id, me.userId),
    ]);
    const answers = poll ? await LivePollAnswer.countDocuments({ poll: poll._id }) : 0;
    res.json({
      phase,
      title: session.title,
      chatEnabled: live?.chatEnabled ?? true,
      messages,
      hands,
      attended,
      leaderboard: board.top,
      poll: poll ? { ...pollDto(poll), answers } : null,
    });
  }),
);

const handActionSchema = z.object({ action: z.enum(["approve", "dismiss"]) });

teachRouter.post(
  "/sessions/:id/hands/:userId",
  handle(async (req, res) => {
    const parsed = handActionSchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "action must be approve or dismiss");
    const { session, id } = await loadLiveForHost(req);
    const userId = req.params.userId ?? "";
    const hand = /^[a-f\d]{24}$/i.test(userId)
      ? await LiveHand.findOne({ session: session._id, user: userId })
      : null;
    if (!hand || hand.status === "lowered") throw new HttpError(404, "This student's hand is no longer raised");
    const speak = parsed.data.action === "approve";
    try {
      await setStudentCanSpeak(id, userId, speak);
    } catch (err) {
      console.error("[live] hand permission", err);
      if (speak) throw new HttpError(409, "This student is not connected right now");
    }
    hand.status = speak ? "speaking" : "lowered";
    if (speak) hand.stageCount = (hand.stageCount ?? 0) + 1;
    await hand.save();
    await broadcast(id, { type: "hand", userId, name: hand.name, status: hand.status });
    res.json({ status: hand.status });
  }),
);

teachRouter.post(
  "/sessions/:id/participants/:userId/remove",
  handle(async (req, res) => {
    const { id } = await loadLiveForHost(req);
    await removeStudent(id, req.params.userId);
    res.json({ ok: true });
  }),
);

teachRouter.post(
  "/sessions/:id/messages",
  handle(async (req, res) => {
    const parsed = z.object({ text: z.string().trim().min(1).max(300) }).safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "Type a message of up to 300 characters");
    const { me, id } = await loadLiveForHost(req);
    const message = await addMessage({
      sessionId: id,
      userId: me.userId,
      name: me.name,
      role: "teacher",
      text: parsed.data.text,
    });
    res.status(201).json({ message });
  }),
);

teachRouter.delete(
  "/sessions/:id/messages/:messageId",
  handle(async (req, res) => {
    const { id } = await loadForHost(req);
    await deleteMessage(id, req.params.messageId);
    res.json({ ok: true });
  }),
);

teachRouter.patch(
  "/sessions/:id/settings",
  handle(async (req, res) => {
    const { id } = await loadLiveForHost(req);
    res.json(await changeSettings(id, req.body));
  }),
);

const pollSchema = z
  .object({
    question: z.string().trim().max(500).default(""),
    options: z.array(z.string().trim().min(1).max(200)).min(2).max(6),
    correctIndex: z.number().int().min(0),
    durationSec: z.number().int().min(10).max(300),
  })
  .refine((p) => p.correctIndex < p.options.length);

teachRouter.post(
  "/sessions/:id/polls",
  handle(async (req, res) => {
    const parsed = pollSchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "A poll needs 2–6 options, a correct answer and 10–300 seconds");
    const { session, id } = await loadLiveForHost(req);
    if (await activePoll(id)) throw new HttpError(409, "Close the current poll first");
    const startedAt = new Date();
    const poll = await LivePoll.create({
      session: session._id,
      ...parsed.data,
      startedAt,
      endsAt: new Date(startedAt.getTime() + parsed.data.durationSec * 1000),
    });
    const dto = pollDto(poll);
    await broadcast(id, { type: "poll_started", poll: dto });
    res.status(201).json({ poll: dto });
  }),
);

teachRouter.post(
  "/sessions/:id/polls/:pollId/close",
  handle(async (req, res) => {
    const { id } = await loadLiveForHost(req);
    const poll = await loadPoll(id, req.params.pollId);
    const now = new Date();
    await LivePoll.updateOne({ _id: poll._id, endsAt: { $gt: now } }, { $set: { endsAt: now } });
    await broadcast(id, { type: "poll_closed", pollId: poll._id.toString() });
    res.json({ ok: true });
  }),
);

teachRouter.get(
  "/sessions/:id/polls/:pollId/result",
  handle(async (req, res) => {
    const { id, me } = await loadForHost(req);
    const poll = await loadPoll(id, req.params.pollId);
    res.json(await pollResult(poll, me.userId));
  }),
);
