import { Router, type Request } from "express";
import mongoose from "mongoose";
import { z } from "zod";
import { ADMIN_PERMISSIONS } from "../constants/adminPermissions.js";
import { requireAdminAuth, requirePermission } from "../middleware/adminAuth.js";
import { ClassSession } from "../models/ClassSession.js";
import { User } from "../models/User.js";
import { writeAdminAudit } from "../services/auditService.js";
import { allowStudentBack, changeSettings, deleteMessage, endClass, removeStudent, saveMaterials } from "./actions.js";
import { handle } from "./http.js";
import { containsRx, paged, parsePage, skipOf } from "../util/paging.js";
import { LiveAttendance, LiveClass, LiveMessage, LivePoll, LivePollAnswer } from "./models.js";
import { classReport } from "./report.js";
import { HttpError, batchLeaderboard, leaderboard, loadSession, openHands, phaseOf } from "./service.js";

/** Every live class, for admins: watch it, moderate it, and look back at chat, polls and ranks. */
export const adminLiveRouter = Router();
adminLiveRouter.use(requireAdminAuth);

const canRead = requirePermission(ADMIN_PERMISSIONS.COURSES_READ);
const canWrite = requirePermission(ADMIN_PERMISSIONS.SCHEDULE_WRITE);

type BatchInfo = { _id: unknown; code: string; course: { title: string; marketingTitle?: string } | null } | null;
const batchLabel = (b: BatchInfo) => (b ? `${b.course?.marketingTitle || b.course?.title || "Program"} · ${b.code}` : "Deleted batch");
const withCourse = { path: "batch", select: "code course", populate: { path: "course", select: "title marketingTitle" } };

const counts = async (model: mongoose.Model<any>, ids: unknown[]) =>
  new Map(
    (await model.aggregate<{ _id: unknown; n: number }>([{ $match: { session: { $in: ids } } }, { $group: { _id: "$session", n: { $sum: 1 } } }])).map(
      (r) => [String(r._id), r.n],
    ),
  );

adminLiveRouter.get(
  "/sessions",
  canRead,
  handle(async (req, res) => {
    const p = parsePage(req.query, {
      from: z.coerce.date(),
      to: z.coerce.date(),
      batchId: z.string().regex(/^[a-f\d]{24}$/i).optional(),
      teacherId: z.string().regex(/^[a-f\d]{24}$/i).optional(),
      subject: z.string().trim().max(120).optional(),
    });
    const filter: Record<string, unknown> = { startsAt: { $gte: p.from, $lt: p.to } };
    if (p.batchId) filter.batch = p.batchId;
    if (p.teacherId) filter.teacher = p.teacherId;
    if (p.subject) filter.subject = p.subject;
    const rx = containsRx(p.q);
    if (rx) filter.$or = [{ title: rx }, { subject: rx }, { teacherName: rx }];
    const [total, sessions] = await Promise.all([
      ClassSession.countDocuments(filter),
      ClassSession.find(filter)
        .populate<{ batch: BatchInfo }>(withCourse)
        .sort({ startsAt: 1, _id: 1 })
        .skip(skipOf(p))
        .limit(p.limit)
        .lean(),
    ]);
    const ids = sessions.map((s) => s._id);
    const [lives, joined, messages, polls] = await Promise.all([
      LiveClass.find({ session: { $in: ids } }).lean(),
      counts(LiveAttendance, ids),
      counts(LiveMessage, ids),
      counts(LivePoll, ids),
    ]);
    const liveBy = new Map(lives.map((l) => [String(l.session), l]));
    res.json(
      paged(
        sessions.map((s) => {
          const id = s._id.toString();
          const live = liveBy.get(id);
          return {
            id,
            title: s.title,
            subject: s.subject,
            teacherName: s.teacherName,
            hasTeacher: Boolean(s.teacher),
            startsAt: s.startsAt.toISOString(),
            durationMinutes: s.durationMinutes,
            batch: batchLabel(s.batch),
            phase: phaseOf(s, live),
            joined: joined.get(id) ?? 0,
            messages: messages.get(id) ?? 0,
            polls: polls.get(id) ?? 0,
            hasRecording: Boolean(live?.recordingUrl),
          };
        }),
        total,
        p,
      ),
    );
  }),
);

adminLiveRouter.get(
  "/sessions/:id",
  canRead,
  handle(async (req, res) => {
    const { session, live } = await loadSession(req.params.id);
    const id = session._id.toString();
    const [messages, polls, answers, board, report, hands, removed] = await Promise.all([
      LiveMessage.find({ session: id }).sort({ createdAt: -1 }).limit(500).lean(),
      LivePoll.find({ session: id }).sort({ startedAt: 1 }).lean(),
      LivePollAnswer.find({ session: id }).select("poll optionIndex").lean(),
      leaderboard(id, null),
      classReport(session),
      openHands(id),
      User.find({ _id: { $in: live?.removedUsers ?? [] } }).select("childName").lean(),
    ]);
    res.json({
      id,
      title: session.title,
      subject: session.subject,
      teacherName: session.teacherName,
      startsAt: session.startsAt.toISOString(),
      durationMinutes: session.durationMinutes,
      phase: phaseOf(session, live),
      chatEnabled: live?.chatEnabled ?? true,
      recordingUrl: live?.recordingUrl ?? "",
      attachments: (live?.attachments ?? []).map((a) => ({ title: a.title ?? "", url: a.url ?? "" })),
      messages: messages.reverse().map((m) => ({
        id: m._id.toString(),
        userId: String(m.user),
        name: m.name,
        role: m.role,
        text: m.text,
        at: m.createdAt.toISOString(),
        deleted: Boolean(m.deletedAt),
      })),
      polls: polls.map((p) => ({
        id: p._id.toString(),
        question: p.question,
        options: p.options,
        correctIndex: p.correctIndex,
        counts: p.options.map((_, i) => answers.filter((a) => String(a.poll) === p._id.toString() && a.optionIndex === i).length),
      })),
      leaderboard: board.top,
      hands,
      removed: removed.map((u) => ({ userId: u._id.toString(), name: u.childName || "Student" })),
      report,
    });
  }),
);

adminLiveRouter.get(
  "/batches/:batchId/leaderboard",
  canRead,
  handle(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.batchId)) throw new HttpError(400, "Invalid batch");
    const board = await batchLeaderboard(req.params.batchId, req.query.days === "30" ? 30 : 7, null);
    // The ranking is computed whole; it is paged here so the table matches every other list.
    const p = parsePage(req.query);
    res.json({ ...paged(board.top.slice(skipOf(p), skipOf(p) + p.limit), board.top.length, p), totalPolls: board.totalPolls, top: board.top });
  }),
);

async function target(req: Request, mustBeLive = false) {
  const { session, live } = await loadSession(req.params.id);
  if (mustBeLive && phaseOf(session, live) !== "live") throw new HttpError(409, "This class is not live");
  return session._id.toString();
}

const audit = (req: Request, action: string, entityId: string, summary = "") =>
  writeAdminAudit({ actorAdminId: req.admin!.id, action, entityType: "ClassSession", entityId, summary, ip: req.ip });

adminLiveRouter.post(
  "/sessions/:id/end",
  canWrite,
  handle(async (req, res) => {
    const id = await target(req, true);
    await endClass(id);
    await audit(req, "live.end", id);
    res.json({ ok: true });
  }),
);

adminLiveRouter.patch(
  "/sessions/:id/settings",
  canWrite,
  handle(async (req, res) => {
    const id = await target(req, true);
    const settings = await changeSettings(id, req.body);
    await audit(req, "live.settings", id, `chat ${settings.chatEnabled ? "on" : "off"}`);
    res.json(settings);
  }),
);

adminLiveRouter.put(
  "/sessions/:id/materials",
  canWrite,
  handle(async (req, res) => {
    const id = await target(req);
    await saveMaterials(id, req.body);
    await audit(req, "live.materials", id);
    res.json({ ok: true });
  }),
);

adminLiveRouter.delete(
  "/sessions/:id/messages/:messageId",
  canWrite,
  handle(async (req, res) => {
    const id = await target(req);
    await deleteMessage(id, req.params.messageId);
    await audit(req, "live.message.delete", id);
    res.json({ ok: true });
  }),
);

adminLiveRouter.post(
  "/sessions/:id/participants/:userId/:action(remove|allow)",
  canWrite,
  handle(async (req, res) => {
    const remove = req.params.action === "remove";
    const id = await target(req, remove);
    await (remove ? removeStudent : allowStudentBack)(id, req.params.userId);
    await audit(req, `live.student.${req.params.action}`, id, req.params.userId);
    res.json({ ok: true });
  }),
);
