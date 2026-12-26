import { Router } from "express";
import mongoose from "mongoose";
import { z } from "zod";
import { ADMIN_PERMISSIONS } from "../constants/adminPermissions.js";
import { handle } from "../live/http.js";
import { HttpError } from "../live/service.js";
import { requireAdminAuth, requirePermission } from "../middleware/adminAuth.js";
import { User } from "../models/User.js";
import { writeAdminAudit } from "../services/auditService.js";
import { FUN_VIDEO_KINDS, FunVideo } from "./models.js";
import { buildReportCard } from "./reportCard.js";
import { learningStreak } from "./streak.js";
import { boolFlag, containsRx, paged, parsePage, skipOf } from "../util/paging.js";

export const adminLearnRouter = Router();
adminLearnRouter.use(requireAdminAuth);

const canRead = requirePermission(ADMIN_PERMISSIONS.COURSES_READ);
const canWrite = requirePermission(ADMIN_PERMISSIONS.COURSES_WRITE);
const isOid = (id: unknown): id is string => typeof id === "string" && /^[a-f\d]{24}$/i.test(id);

const url = z.string().trim().max(2048).refine((v) => v === "" || /^https?:\/\//i.test(v), "Use a full https:// link");
const videoBody = z.object({
  kind: z.enum(FUN_VIDEO_KINDS),
  title: z.string().trim().min(1).max(200),
  subject: z.string().trim().max(80).default(""),
  videoUrl: url.refine((v) => v !== "", "Video link is required"),
  thumbnailUrl: url.default(""),
  durationSec: z.number().int().min(0).max(4 * 60 * 60).default(0),
  grades: z.array(z.number().int().min(1).max(12)).max(12).default([]),
  isActive: z.boolean().default(true),
  publishAt: z.string().datetime({ offset: true }).optional(),
  sortOrder: z.number().int().default(0),
});

const dto = (v: Record<string, unknown> & { _id: unknown; publishAt: Date }) => ({
  id: String(v._id),
  kind: v.kind,
  title: v.title,
  subject: v.subject,
  videoUrl: v.videoUrl,
  thumbnailUrl: v.thumbnailUrl,
  durationSec: v.durationSec,
  grades: v.grades,
  isActive: v.isActive,
  publishAt: v.publishAt.toISOString(),
  sortOrder: v.sortOrder,
  views: v.views,
});

adminLearnRouter.get(
  "/fun-videos",
  canRead,
  handle(async (req, res) => {
    const p = parsePage(req.query, {
      kind: z.enum(FUN_VIDEO_KINDS).optional(),
      active: boolFlag,
      /** live: active and already published; scheduled: publishes later. */
      state: z.enum(["live", "scheduled", "hidden"]).optional(),
      grade: z.coerce.number().int().min(1).max(12).optional(),
    });
    const filter: Record<string, unknown> = {};
    if (p.kind) filter.kind = p.kind;
    if (p.active !== undefined) filter.isActive = p.active;
    const now = new Date();
    if (p.state === "live") Object.assign(filter, { isActive: true, publishAt: { $lte: now } });
    if (p.state === "scheduled") Object.assign(filter, { isActive: true, publishAt: { $gt: now } });
    if (p.state === "hidden") filter.isActive = false;
    if (p.grade) filter.$and = [{ $or: [{ grades: p.grade }, { grades: { $size: 0 } }] }];
    const rx = containsRx(p.q);
    if (rx) filter.$or = [{ title: rx }, { subject: rx }];
    const [total, rows] = await Promise.all([
      FunVideo.countDocuments(filter),
      FunVideo.find(filter).sort({ publishAt: -1, _id: -1 }).skip(skipOf(p)).limit(p.limit).lean(),
    ]);
    res.json(paged(rows.map(dto), total, p));
  }),
);

adminLearnRouter.post(
  "/fun-videos",
  canWrite,
  handle(async (req, res) => {
    const parsed = videoBody.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, Object.values(parsed.error.flatten().fieldErrors).flat()[0] ?? "Check the form");
    const { publishAt, ...rest } = parsed.data;
    const doc = await FunVideo.create({ ...rest, publishAt: publishAt ? new Date(publishAt) : new Date() });
    await writeAdminAudit({
      actorAdminId: req.admin!.id,
      action: "fun_video.create",
      entityType: "FunVideo",
      entityId: String(doc._id),
      summary: `${doc.kind}: ${doc.title}`,
      ip: req.ip,
    });
    res.status(201).json({ video: dto(doc.toObject()) });
  }),
);

adminLearnRouter.patch(
  "/fun-videos/:id",
  canWrite,
  handle(async (req, res) => {
    if (!isOid(req.params.id)) throw new HttpError(400, "Invalid video id");
    const parsed = videoBody.partial().safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, Object.values(parsed.error.flatten().fieldErrors).flat()[0] ?? "Check the form");
    const { publishAt, ...rest } = parsed.data;
    const doc = await FunVideo.findByIdAndUpdate(
      req.params.id,
      { $set: { ...rest, ...(publishAt ? { publishAt: new Date(publishAt) } : {}) } },
      { new: true, runValidators: true },
    ).lean();
    if (!doc) throw new HttpError(404, "Video not found");
    await writeAdminAudit({
      actorAdminId: req.admin!.id,
      action: "fun_video.update",
      entityType: "FunVideo",
      entityId: String(doc._id),
      summary: doc.title,
      ip: req.ip,
    });
    res.json({ video: dto(doc) });
  }),
);

adminLearnRouter.delete(
  "/fun-videos/:id",
  canWrite,
  handle(async (req, res) => {
    if (!isOid(req.params.id)) throw new HttpError(400, "Invalid video id");
    const doc = await FunVideo.findByIdAndDelete(req.params.id).lean();
    if (!doc) throw new HttpError(404, "Video not found");
    await writeAdminAudit({
      actorAdminId: req.admin!.id,
      action: "fun_video.delete",
      entityType: "FunVideo",
      entityId: String(doc._id),
      summary: doc.title,
      ip: req.ip,
    });
    res.json({ ok: true });
  }),
);

/** The same weekly report card the family sees, for a support call. */
adminLearnRouter.get(
  "/students/:id/report-card",
  requirePermission(ADMIN_PERMISSIONS.STUDENTS_READ),
  handle(async (req, res) => {
    if (!isOid(req.params.id)) throw new HttpError(400, "Invalid student id");
    const user = await User.exists({ _id: req.params.id });
    if (!user) throw new HttpError(404, "Student not found");
    const q = z
      .object({ batchId: z.string().regex(/^[a-f\d]{24}$/i).optional(), weekOffset: z.coerce.number().int().default(0) })
      .safeParse(req.query);
    if (!q.success) throw new HttpError(400, "Invalid report card request");
    const id = new mongoose.Types.ObjectId(req.params.id);
    const [card, streak] = await Promise.all([buildReportCard(id, q.data.batchId, q.data.weekOffset), learningStreak(id)]);
    res.json({ ...card, streak });
  }),
);
