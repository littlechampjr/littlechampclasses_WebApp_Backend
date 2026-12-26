import { Router } from "express";
import mongoose from "mongoose";
import { z } from "zod";
import { handle } from "../live/http.js";
import { LiveClass } from "../live/models.js";
import { HttpError } from "../live/service.js";
import { ClassSession } from "../models/ClassSession.js";
import { Course } from "../models/Course.js";
import { CourseAssignment } from "../models/CourseAssignment.js";
import { CourseBatch } from "../models/CourseBatch.js";
import { containsRx, paged, parsePage, skipOf } from "../util/paging.js";
import { canHost, isId, requireScope, type Scope } from "./scope.js";

/** Homework a teacher may see: their own, and what the admin set for their courses. */
export function myHomeworkFilter(scope: Scope): Record<string, unknown> {
  return {
    course: { $in: scope.courseIds },
    $or: [{ teacher: new mongoose.Types.ObjectId(scope.me.teacherId) }, { teacher: null }],
  };
}

export const teachHomeworkRouter = Router();

const id = z.string().regex(/^[a-f\d]{24}$/i);
const httpsUrl = z.string().trim().url().max(1000).startsWith("https://");

const bodySchema = z.object({
  courseId: id.optional(),
  batchId: z.union([id, z.null()]).optional(),
  sessionId: z.union([id, z.null()]).optional(),
  title: z.string().trim().min(1).max(300),
  description: z.string().trim().max(12000).default(""),
  dueAt: z.string().datetime({ offset: true }),
  attachmentUrl: z.union([z.literal(""), httpsUrl]).default(""),
  isActive: z.boolean().default(true),
});

type Row = {
  _id: mongoose.Types.ObjectId;
  course: unknown;
  batch?: unknown;
  session?: unknown;
  teacher?: unknown;
  title: string;
  description?: string;
  dueAt: Date;
  attachmentUrl?: string;
  isActive?: boolean;
  createdAt?: Date;
};

async function dtos(scope: Scope, rows: Row[]) {
  const [batches, sessions] = await Promise.all([
    CourseBatch.find({ _id: { $in: rows.map((r) => r.batch).filter(Boolean) } })
      .select("code")
      .lean(),
    ClassSession.find({ _id: { $in: rows.map((r) => r.session).filter(Boolean) } })
      .select("title startsAt")
      .lean(),
  ]);
  const courseTitles = new Map(
    (
      await Course.find({ _id: { $in: [...new Set(rows.map((r) => String(r.course)))] } })
        .select("title marketingTitle")
        .lean()
    ).map((c) => [String(c._id), c.marketingTitle || c.title]),
  );
  const code = new Map(batches.map((b) => [String(b._id), b.code]));
  const cls = new Map(sessions.map((s) => [String(s._id), s]));
  return rows.map((h) => {
    const s = h.session ? cls.get(String(h.session)) : undefined;
    return {
      id: String(h._id),
      courseId: String(h.course),
      courseTitle: courseTitles.get(String(h.course)) ?? "Program",
      batchId: h.batch ? String(h.batch) : null,
      batchCode: h.batch ? (code.get(String(h.batch)) ?? "") : "",
      sessionId: h.session ? String(h.session) : null,
      sessionTitle: s?.title ?? "",
      sessionStartsAt: s?.startsAt?.toISOString() ?? null,
      title: h.title,
      description: h.description ?? "",
      dueAt: h.dueAt.toISOString(),
      attachmentUrl: h.attachmentUrl ?? "",
      isActive: h.isActive !== false,
      /** Admin-set homework is shown but only the admin changes it. */
      mine: String(h.teacher ?? "") === scope.me.teacherId,
      createdAt: h.createdAt?.toISOString() ?? null,
    };
  });
}

teachHomeworkRouter.get(
  "/",
  handle(async (req, res) => {
    const scope = await requireScope(req);
    const p = parsePage(req.query, {
      courseId: id.optional(),
      batchId: id.optional(),
      sessionId: id.optional(),
      when: z.enum(["upcoming", "past", "all"]).default("all"),
    });
    const and: Record<string, unknown>[] = [myHomeworkFilter(scope)];
    if (p.courseId) and.push({ course: p.courseId });
    if (p.batchId) and.push({ $or: [{ batch: p.batchId }, { batch: null }] });
    if (p.sessionId) and.push({ session: p.sessionId });
    if (p.when === "upcoming") and.push({ dueAt: { $gte: new Date() } });
    if (p.when === "past") and.push({ dueAt: { $lt: new Date() } });
    const rx = containsRx(p.q);
    if (rx) and.push({ $or: [{ title: rx }, { description: rx }] });
    const where = { $and: and };
    const [total, rows] = await Promise.all([
      CourseAssignment.countDocuments(where),
      CourseAssignment.find(where)
        .sort({ dueAt: p.when === "upcoming" ? 1 : -1 })
        .skip(skipOf(p))
        .limit(p.limit)
        .lean(),
    ]);
    res.json(paged(await dtos(scope, rows as Row[]), total, p));
  }),
);

/** Works out course, batch and class from the body and checks each belongs to this teacher. */
async function target(scope: Scope, b: z.infer<typeof bodySchema>) {
  if (b.sessionId) {
    const s = await ClassSession.findById(b.sessionId).lean();
    if (!s) throw new HttpError(404, "Class not found");
    const live = await LiveClass.findOne({ session: s._id }).lean();
    if (!canHost(scope.me, s, live) || (!s.teacher && !scope.hasBatch(s.batch))) {
      throw new HttpError(403, "This class is assigned to another teacher");
    }
    const batch = await CourseBatch.findById(s.batch).select("course").lean();
    if (!batch) throw new HttpError(404, "Batch not found");
    return { course: batch.course, batch: s.batch, session: s._id };
  }
  if (b.batchId) {
    if (!scope.hasBatch(b.batchId)) throw new HttpError(403, "This batch is not one of yours");
    const batch = await CourseBatch.findById(b.batchId).select("course").lean();
    if (!batch) throw new HttpError(404, "Batch not found");
    if (b.courseId && String(batch.course) !== b.courseId) throw new HttpError(400, "This batch is not in that course");
    return { course: batch.course, batch: batch._id, session: null };
  }
  if (!b.courseId) throw new HttpError(400, "Choose a course, batch or class");
  if (!scope.hasCourse(b.courseId)) throw new HttpError(403, "This course is not one of yours");
  return { course: new mongoose.Types.ObjectId(b.courseId), batch: null, session: null };
}

teachHomeworkRouter.post(
  "/",
  handle(async (req, res) => {
    const scope = await requireScope(req);
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "Add a title, a due date and (optionally) an https:// file link");
    const where = await target(scope, parsed.data);
    const doc = await CourseAssignment.create({
      ...where,
      teacher: scope.me.teacherId,
      title: parsed.data.title,
      description: parsed.data.description,
      dueAt: new Date(parsed.data.dueAt),
      attachmentUrl: parsed.data.attachmentUrl,
      isActive: parsed.data.isActive,
    });
    const [dto] = await dtos(scope, [doc.toObject() as Row]);
    res.status(201).json({ homework: dto });
  }),
);

async function loadMine(scope: Scope, hwId: string | undefined) {
  if (!isId(hwId)) throw new HttpError(400, "Invalid homework id");
  const doc = await CourseAssignment.findById(hwId).lean();
  if (!doc) throw new HttpError(404, "Homework not found");
  if (String(doc.teacher ?? "") !== scope.me.teacherId) throw new HttpError(403, "Only the teacher who set this homework can change it");
  return doc;
}

teachHomeworkRouter.patch(
  "/:id",
  handle(async (req, res) => {
    const scope = await requireScope(req);
    const doc = await loadMine(scope, req.params.id);
    const parsed = bodySchema.partial().safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "Check the title, due date and file link");
    const b = parsed.data;
    const set: Record<string, unknown> = {};
    if (b.sessionId !== undefined || b.batchId !== undefined || b.courseId !== undefined) {
      Object.assign(
        set,
        await target(scope, {
          ...b,
          courseId: b.courseId ?? String(doc.course),
          title: "x",
          description: "",
          dueAt: new Date().toISOString(),
          attachmentUrl: "",
          isActive: true,
        }),
      );
    }
    if (b.title !== undefined) set.title = b.title;
    if (b.description !== undefined) set.description = b.description;
    if (b.dueAt !== undefined) set.dueAt = new Date(b.dueAt);
    if (b.attachmentUrl !== undefined) set.attachmentUrl = b.attachmentUrl;
    if (b.isActive !== undefined) set.isActive = b.isActive;
    await CourseAssignment.updateOne({ _id: doc._id }, { $set: set });
    const fresh = await CourseAssignment.findById(doc._id).lean();
    const [dto] = await dtos(scope, [fresh as Row]);
    res.json({ homework: dto });
  }),
);

teachHomeworkRouter.delete(
  "/:id",
  handle(async (req, res) => {
    const scope = await requireScope(req);
    const doc = await loadMine(scope, req.params.id);
    await CourseAssignment.deleteOne({ _id: doc._id });
    res.json({ ok: true });
  }),
);
