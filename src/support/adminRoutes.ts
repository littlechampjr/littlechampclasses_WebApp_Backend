import { Router } from "express";
import mongoose from "mongoose";
import { z } from "zod";
import { ADMIN_PERMISSIONS } from "../constants/adminPermissions.js";
import { handle } from "../live/http.js";
import { HttpError } from "../live/service.js";
import { requireAdminAuth, requirePermission } from "../middleware/adminAuth.js";
import { CourseBatch } from "../models/CourseBatch.js";
import { writeAdminAudit } from "../services/auditService.js";
import { answerDoubt, doubtQueue } from "./doubts.js";
import { Doubt, Notice, ParentMeeting } from "./models.js";

export const adminSupportRouter = Router();
adminSupportRouter.use(requireAdminAuth);

const canRead = requirePermission(ADMIN_PERMISSIONS.SUPPORT_READ);
const canWrite = requirePermission(ADMIN_PERMISSIONS.SUPPORT_WRITE);
const objectId = z.string().refine((v) => mongoose.isValidObjectId(v));

type BatchInfo = { code: string; course: { title: string; marketingTitle?: string } | null } | null;
const label = (b: BatchInfo) => (b ? `${b.course?.marketingTitle || b.course?.title || "Program"} · ${b.code}` : "Deleted batch");
const withCourse = { path: "batch", select: "code course", populate: { path: "course", select: "title marketingTitle" } };

/** Every batch with its course name, for pickers across the admin panel. */
adminSupportRouter.get(
  "/batches",
  handle(async (_req, res) => {
    const rows = await CourseBatch.find({ isActive: true })
      .populate<{ course: { title: string; marketingTitle?: string } | null }>("course", "title marketingTitle")
      .sort({ endsAt: -1 })
      .lean();
    res.json({ batches: rows.map((b) => ({ id: b._id.toString(), label: label(b) })) });
  }),
);

adminSupportRouter.get(
  "/doubts",
  canRead,
  handle(async (req, res) => {
    res.json({ doubts: await doubtQueue(req.query.answered === "1") });
  }),
);

adminSupportRouter.post(
  "/doubts/:id/answer",
  canWrite,
  handle(async (req, res) => {
    await answerDoubt(req.params.id, req.body, "Little Champ team");
    res.json({ ok: true });
  }),
);

const noticeSchema = z.object({
  title: z.string().trim().min(1).max(120),
  body: z.string().trim().min(1).max(2000),
  batchId: objectId.nullable(),
});

adminSupportRouter.get(
  "/notices",
  canRead,
  handle(async (_req, res) => {
    const rows = await Notice.find().populate<{ batch: BatchInfo }>(withCourse).sort({ createdAt: -1 }).limit(100).lean();
    // `batch` is replaced by its document, so a deleted batch and "everyone" both look empty: check the raw value.
    const raw = new Map((await Notice.find({ _id: { $in: rows.map((n) => n._id) } }).select("batch").lean()).map((n) => [String(n._id), n.batch]));
    res.json({
      notices: rows.map((n) => ({
        id: n._id.toString(),
        title: n.title,
        body: n.body,
        audience: raw.get(String(n._id)) ? label(n.batch) : "Everyone",
        at: n.createdAt.toISOString(),
      })),
    });
  }),
);

adminSupportRouter.post(
  "/notices",
  canWrite,
  handle(async (req, res) => {
    const parsed = noticeSchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "Enter a title and a message");
    const { batchId, ...text } = parsed.data;
    const notice = await Notice.create({ ...text, batch: batchId });
    await writeAdminAudit({ actorAdminId: req.admin!.id, action: "notice.create", entityType: "Notice", entityId: String(notice._id), summary: text.title, ip: req.ip });
    res.status(201).json({ id: String(notice._id) });
  }),
);

const meetingSchema = z.object({
  batchId: objectId,
  teacherName: z.string().trim().min(1).max(120),
  startsAt: z.string().datetime({ offset: true }),
  durationMinutes: z.number().int().min(5).max(120),
  /** Back-to-back slots made in one go. */
  count: z.number().int().min(1).max(30),
  meetUrl: z.string().trim().url().startsWith("https://").max(1000),
});

adminSupportRouter.get(
  "/meetings",
  canRead,
  handle(async (_req, res) => {
    const rows = await ParentMeeting.find({ startsAt: { $gte: new Date(Date.now() - 7 * 864e5) } })
      .populate<{ batch: BatchInfo }>(withCourse)
      .populate<{ user: { childName?: string; phoneE164: string } | null }>("user", "childName phoneE164")
      .sort({ startsAt: 1 })
      .limit(500)
      .lean();
    res.json({
      meetings: rows.map((m) => ({
        id: m._id.toString(),
        batch: label(m.batch),
        teacherName: m.teacherName,
        startsAt: m.startsAt.toISOString(),
        durationMinutes: m.durationMinutes,
        meetUrl: m.meetUrl,
        bookedBy: m.user ? `${m.user.childName || "Student"} · ${m.user.phoneE164}` : null,
      })),
    });
  }),
);

adminSupportRouter.post(
  "/meetings",
  canWrite,
  handle(async (req, res) => {
    const parsed = meetingSchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "Fill in batch, teacher, time, length and an https:// meeting link");
    const { batchId, count, startsAt, ...slot } = parsed.data;
    const first = new Date(startsAt).getTime();
    if (first < Date.now()) throw new HttpError(400, "Choose a time in the future");
    await ParentMeeting.insertMany(
      Array.from({ length: count }, (_, i) => ({ ...slot, batch: batchId, startsAt: new Date(first + i * slot.durationMinutes * 60_000) })),
    );
    res.status(201).json({ created: count });
  }),
);

/** Notices and meeting slots can simply be removed; doubts too, if a child wrote something unsuitable. */
adminSupportRouter.delete(
  "/:kind(notices|meetings|doubts)/:id",
  canWrite,
  handle(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) throw new HttpError(400, "Invalid id");
    const _id = req.params.id;
    if (req.params.kind === "notices") await Notice.deleteOne({ _id });
    else if (req.params.kind === "meetings") await ParentMeeting.deleteOne({ _id });
    else await Doubt.deleteOne({ _id });
    await writeAdminAudit({ actorAdminId: req.admin!.id, action: `${req.params.kind}.delete`, entityType: "Support", entityId: _id, ip: req.ip });
    res.json({ ok: true });
  }),
);
