import { Router } from "express";
import mongoose from "mongoose";
import { z } from "zod";
import { ADMIN_PERMISSIONS } from "../../constants/adminPermissions.js";
import { requireAdminAuth, requirePermission } from "../../middleware/adminAuth.js";
import { handle } from "../../live/http.js";
import { LiveClass } from "../../live/models.js";
import { classReport } from "../../live/report.js";
import { loadSession, phaseOf } from "../../live/service.js";
import { ClassSession } from "../../models/ClassSession.js";
import { CourseBatch } from "../../models/CourseBatch.js";
import { Teacher } from "../../models/Teacher.js";
import { writeAdminAudit } from "../../services/auditService.js";
import { asyncHandler } from "../../util/asyncHandler.js";
import { env } from "../../env.js";
import { LiveAttendance } from "../../live/models.js";
import { HttpError } from "../../live/service.js";
import { Enrollment } from "../../models/Enrollment.js";
import { User } from "../../models/User.js";
import { boolFlag, containsRx, paged, parsePage, phoneDigits, skipOf } from "../../util/paging.js";
import { ymdInTz, zonedDayStartUtc } from "../../util/scheduleTime.js";

export const adminScheduleRouter = Router({ mergeParams: true });

adminScheduleRouter.use(requireAdminAuth);

async function applyTeacherDenorm(body: {
  teacher?: mongoose.Types.ObjectId | null;
  teacherName?: string;
  teacherImageUrl?: string;
}): Promise<void> {
  if (!body.teacher) return;
  const t = await Teacher.findById(body.teacher).lean();
  if (t) {
    body.teacherName = t.name;
    body.teacherImageUrl = t.imageUrl ?? "";
  }
}

const batchCreate = z.object({
  code: z.string().min(1).max(32),
  startsAt: z.string(),
  endsAt: z.string(),
  isActive: z.boolean().optional(),
  sortOrder: z.number().optional(),
});

adminScheduleRouter.get(
  "/",
  requirePermission(ADMIN_PERMISSIONS.COURSES_READ),
  handle(async (req, res) => {
    const courseId = req.params.courseId as string;
    if (!mongoose.isValidObjectId(courseId)) throw new HttpError(400, "Invalid course id");
    const p = parsePage(req.query, { active: boolFlag });
    const filter: Record<string, unknown> = { course: courseId };
    if (p.active !== undefined) filter.isActive = p.active;
    const rx = containsRx(p.q);
    if (rx) filter.code = rx;
    const [total, rows] = await Promise.all([
      CourseBatch.countDocuments(filter),
      CourseBatch.find(filter).sort({ sortOrder: 1, startsAt: -1 }).skip(skipOf(p)).limit(p.limit).lean(),
    ]);
    const ids = rows.map((b) => b._id);
    const now = new Date();
    const group = (model: mongoose.Model<any>, match: Record<string, unknown>) =>
      model.aggregate<{ _id: unknown; n: number }>([{ $match: { batch: { $in: ids }, ...match } }, { $group: { _id: "$batch", n: { $sum: 1 } } }]);
    const [students, upcoming, total_] = await Promise.all([
      group(Enrollment, { status: "active" }),
      group(ClassSession, { startsAt: { $gte: now } }),
      group(ClassSession, {}),
    ]);
    const by = (rows: { _id: unknown; n: number }[]) => new Map(rows.map((r) => [String(r._id), r.n]));
    const [st, up, all] = [by(students), by(upcoming), by(total_)];
    res.json(
      paged(
        rows.map((b) => ({
          id: b._id.toString(),
          code: b.code,
          startsAt: b.startsAt,
          endsAt: b.endsAt,
          isActive: b.isActive,
          sortOrder: b.sortOrder ?? 0,
          students: st.get(b._id.toString()) ?? 0,
          upcomingClasses: up.get(b._id.toString()) ?? 0,
          classes: all.get(b._id.toString()) ?? 0,
        })),
        total,
        p,
      ),
    );
  }),
);

adminScheduleRouter.post(
  "/",
  requirePermission(ADMIN_PERMISSIONS.SCHEDULE_WRITE),
  asyncHandler(async (req, res) => {
    const courseId = req.params.courseId as string;
    if (!mongoose.isValidObjectId(courseId)) {
      res.status(400).json({ error: "Invalid course id" });
      return;
    }
    const parsed = batchCreate.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten().fieldErrors });
      return;
    }
    const { code, startsAt, endsAt, isActive, sortOrder } = parsed.data;
    try {
      const doc = await CourseBatch.create({
        course: new mongoose.Types.ObjectId(courseId),
        code: code.toUpperCase(),
        startsAt: new Date(startsAt),
        endsAt: new Date(endsAt),
        isActive: isActive !== false,
        sortOrder: sortOrder ?? 0,
      });
      await writeAdminAudit({
        actorAdminId: req.admin!.id,
        action: "batch.create",
        entityType: "CourseBatch",
        entityId: doc._id.toString(),
        ip: req.ip,
      });
      res.status(201).json({ id: doc._id.toString() });
    } catch (e: unknown) {
      if (e && typeof e === "object" && "code" in e && (e as { code?: number }).code === 11000) {
        res.status(409).json({ error: "Batch code already exists for this course" });
        return;
      }
      throw e;
    }
  }),
);

const batchPatch = batchCreate.partial();

export const adminBatchRootRouter = Router();
adminBatchRootRouter.use(requireAdminAuth);

adminBatchRootRouter.patch(
  "/batches/:batchId",
  requirePermission(ADMIN_PERMISSIONS.SCHEDULE_WRITE),
  asyncHandler(async (req, res) => {
    const { batchId } = req.params;
    if (!mongoose.isValidObjectId(batchId)) {
      res.status(400).json({ error: "Invalid batch id" });
      return;
    }
    const parsed = batchPatch.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten().fieldErrors });
      return;
    }
    const b = parsed.data;
    const set: Record<string, unknown> = { ...b };
    if (b.startsAt) set.startsAt = new Date(b.startsAt);
    if (b.endsAt) set.endsAt = new Date(b.endsAt);
    if (b.code) set.code = b.code.toUpperCase();
    const updated = await CourseBatch.findByIdAndUpdate(batchId, { $set: set }, { new: true }).lean();
    if (!updated) {
      res.status(404).json({ error: "Batch not found" });
      return;
    }
    await writeAdminAudit({
      actorAdminId: req.admin!.id,
      action: "batch.update",
      entityType: "CourseBatch",
      entityId: batchId,
      ip: req.ip,
    });
    res.json({ ok: true });
  }),
);

adminBatchRootRouter.delete(
  "/batches/:batchId",
  requirePermission(ADMIN_PERMISSIONS.SCHEDULE_WRITE),
  asyncHandler(async (req, res) => {
    const { batchId } = req.params;
    if (!mongoose.isValidObjectId(batchId)) {
      res.status(400).json({ error: "Invalid batch id" });
      return;
    }
    await ClassSession.deleteMany({ batch: batchId });
    await CourseBatch.findByIdAndDelete(batchId);
    await writeAdminAudit({
      actorAdminId: req.admin!.id,
      action: "batch.delete",
      entityType: "CourseBatch",
      entityId: batchId,
      ip: req.ip,
    });
    res.json({ ok: true });
  }),
);

const sessionCreate = z.object({
  startsAt: z.string(),
  durationMinutes: z.number().int().min(1).max(600),
  subject: z.string().min(1).max(120),
  title: z.string().min(1).max(200),
  teacher: z.union([z.string(), z.null()]).optional(),
  teacherName: z.string().max(200).optional(),
  teacherImageUrl: z.string().max(4000).optional(),
  meetUrl: z.string().max(4000).optional(),
  statusMicrocopy: z.string().max(280).optional(),
  hasAttachments: z.boolean().optional(),
  sortOrder: z.number().optional(),
});

export const adminSessionsRouter = Router({ mergeParams: true });
adminSessionsRouter.use(requireAdminAuth);

adminSessionsRouter.get(
  "/",
  requirePermission(ADMIN_PERMISSIONS.COURSES_READ),
  handle(async (req, res) => {
    const batchId = req.params.batchId as string;
    if (!mongoose.isValidObjectId(batchId)) throw new HttpError(400, "Invalid batch id");
    const p = parsePage(req.query, {
      when: z.enum(["upcoming", "past", "all"]).default("all"),
      subject: z.string().trim().max(120).optional(),
      teacherId: z.string().regex(/^[a-f\d]{24}$/i).optional(),
    });
    const now = new Date();
    // A class that started in the last couple of hours may still be on; keep it with "upcoming".
    const recent = new Date(now.getTime() - 2 * 60 * 60_000);
    const filter: Record<string, unknown> = { batch: batchId };
    if (p.when === "upcoming") filter.startsAt = { $gte: recent };
    if (p.when === "past") filter.startsAt = { $lt: recent };
    if (p.subject) filter.subject = p.subject;
    if (p.teacherId) filter.teacher = p.teacherId;
    const rx = containsRx(p.q);
    if (rx) filter.$or = [{ title: rx }, { subject: rx }, { teacherName: rx }];
    const [total, rows] = await Promise.all([
      ClassSession.countDocuments(filter),
      ClassSession.find(filter)
        .sort(p.when === "past" ? { startsAt: -1, sortOrder: 1 } : { startsAt: 1, sortOrder: 1 })
        .skip(skipOf(p))
        .limit(p.limit)
        .lean(),
    ]);
    const lives = await LiveClass.find({ session: { $in: rows.map((s) => s._id) } }).lean();
    const liveBy = new Map(lives.map((l) => [String(l.session), l]));
    const attendance = await LiveAttendance.aggregate<{ _id: unknown; n: number }>([
      { $match: { session: { $in: rows.map((s) => s._id) } } },
      { $group: { _id: "$session", n: { $sum: 1 } } },
    ]);
    const joinedBy = new Map(attendance.map((a) => [String(a._id), a.n]));
    res.json(
      paged(
        rows.map((s) => {
          const live = liveBy.get(s._id.toString());
          return {
            id: s._id.toString(),
            startsAt: s.startsAt,
            durationMinutes: s.durationMinutes,
            subject: s.subject,
            title: s.title,
            teacher: s.teacher ? String(s.teacher) : null,
            teacherName: s.teacherName ?? "",
            teacherImageUrl: s.teacherImageUrl ?? "",
            meetUrl: s.meetUrl ?? "",
            statusMicrocopy: s.statusMicrocopy ?? "",
            hasAttachments: Boolean(s.hasAttachments),
            sortOrder: s.sortOrder ?? 0,
            phase: phaseOf(s, live),
            /** False for classes held elsewhere, e.g. on Google Meet: they have no report. */
            heldInStudio: Boolean(live?.startedAt),
            joined: joinedBy.get(s._id.toString()) ?? 0,
            hasRecording: Boolean(live?.recordingUrl),
          };
        }),
        total,
        p,
      ),
    );
  }),
);

/** Children in a batch, with how much of it they have attended. */
adminBatchRootRouter.get(
  "/batches/:batchId/students",
  requirePermission(ADMIN_PERMISSIONS.STUDENTS_READ),
  handle(async (req, res) => {
    const { batchId } = req.params;
    if (!mongoose.isValidObjectId(batchId)) throw new HttpError(400, "Invalid batch id");
    const p = parsePage(req.query, { status: z.enum(["active", "cancelled", "expired", "all"]).default("active") });
    const filter: Record<string, unknown> = { batch: batchId };
    if (p.status !== "all") filter.status = p.status;
    if (p.q) {
      const rx = containsRx(p.q)!;
      const digits = phoneDigits(p.q);
      const users = await User.find({ $or: [{ childName: rx }, ...(digits ? [{ phoneE164: new RegExp(digits) }] : [])] })
        .select("_id")
        .limit(1000)
        .lean();
      filter.user = { $in: users.map((u) => u._id) };
    }
    const [total, rows] = await Promise.all([
      Enrollment.countDocuments(filter),
      Enrollment.find(filter)
        .populate<{ user: { _id: unknown; childName?: string; phoneE164: string; childGrade?: number | null } | null }>(
          "user",
          "childName phoneE164 childGrade",
        )
        .sort({ purchasedAt: -1 })
        .skip(skipOf(p))
        .limit(p.limit)
        .lean(),
    ]);
    const held = await ClassSession.find({ batch: batchId, startsAt: { $lt: new Date() } }).distinct("_id");
    const attended = await LiveAttendance.aggregate<{ _id: unknown; n: number; secs: number }>([
      { $match: { session: { $in: held }, user: { $in: rows.map((r) => r.user?._id).filter(Boolean) } } },
      { $group: { _id: "$user", n: { $sum: 1 }, secs: { $sum: "$secondsPresent" } } },
    ]);
    const attBy = new Map(attended.map((a) => [String(a._id), a]));
    res.json({
      ...paged(
        rows.map((e) => {
          const a = e.user ? attBy.get(String(e.user._id)) : undefined;
          return {
            enrollmentId: e._id.toString(),
            userId: e.user ? String(e.user._id) : "",
            name: e.user?.childName || "",
            phone: e.user?.phoneE164 ?? "",
            grade: e.user?.childGrade ?? null,
            status: e.status,
            source: e.source,
            since: e.purchasedAt.toISOString(),
            classesAttended: a?.n ?? 0,
            minutes: Math.round((a?.secs ?? 0) / 60),
          };
        }),
        total,
        p,
      ),
      classesHeld: held.length,
    });
  }),
);

adminBatchRootRouter.get(
  "/sessions/:sessionId/report",
  requirePermission(ADMIN_PERMISSIONS.COURSES_READ),
  handle(async (req, res) => {
    const { session } = await loadSession(req.params.sessionId);
    res.json(await classReport(session));
  }),
);

adminSessionsRouter.post(
  "/",
  requirePermission(ADMIN_PERMISSIONS.SCHEDULE_WRITE),
  asyncHandler(async (req, res) => {
    const batchId = req.params.batchId as string;
    if (!mongoose.isValidObjectId(batchId)) {
      res.status(400).json({ error: "Invalid batch id" });
      return;
    }
    const parsed = sessionCreate.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten().fieldErrors });
      return;
    }
    const batch = await CourseBatch.exists({ _id: batchId });
    if (!batch) {
      res.status(404).json({ error: "Batch not found" });
      return;
    }

    const teacherOid =
      parsed.data.teacher && mongoose.isValidObjectId(parsed.data.teacher)
        ? new mongoose.Types.ObjectId(parsed.data.teacher)
        : null;

    const doc = await ClassSession.create({
      batch: new mongoose.Types.ObjectId(batchId),
      startsAt: new Date(parsed.data.startsAt),
      durationMinutes: parsed.data.durationMinutes,
      subject: parsed.data.subject,
      title: parsed.data.title,
      teacher: teacherOid,
      teacherName: parsed.data.teacherName ?? "",
      teacherImageUrl: parsed.data.teacherImageUrl ?? "",
      meetUrl: parsed.data.meetUrl ?? "",
      statusMicrocopy: parsed.data.statusMicrocopy ?? "",
      hasAttachments: parsed.data.hasAttachments ?? false,
      sortOrder: parsed.data.sortOrder ?? 0,
    });

    if (teacherOid) {
      await applyTeacherDenorm(doc);
      await doc.save();
    }

    await writeAdminAudit({
      actorAdminId: req.admin!.id,
      action: "session.create",
      entityType: "ClassSession",
      entityId: doc._id.toString(),
      ip: req.ip,
    });

    res.status(201).json({ id: doc._id.toString() });
  }),
);

const bulkCreate = z.object({
  /** First day, YYYY-MM-DD in the school's time zone. */
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** 0 = Sunday … 6 = Saturday. */
  weekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7),
  /** 24-hour "HH:mm" in the school's time zone. */
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  weeks: z.number().int().min(1).max(52),
  durationMinutes: z.number().int().min(10).max(240),
  subject: z.string().trim().min(1).max(120),
  /** "{n}" becomes the class number, e.g. "Fractions – Class {n}". */
  title: z.string().trim().min(1).max(200),
  teacher: z.union([z.string().regex(/^[a-f\d]{24}$/i), z.null()]).optional(),
  /** Skip days that already have a class at the same time in this batch. */
  skipExisting: z.boolean().default(true),
});

/** Plan a whole timetable at once: chosen weekdays at one time, for N weeks. */
adminSessionsRouter.post(
  "/bulk",
  requirePermission(ADMIN_PERMISSIONS.SCHEDULE_WRITE),
  handle(async (req, res) => {
    const batchId = req.params.batchId as string;
    if (!mongoose.isValidObjectId(batchId)) throw new HttpError(400, "Invalid batch id");
    const parsed = bulkCreate.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? "Check the timetable");
    const b = parsed.data;
    if (!(await CourseBatch.exists({ _id: batchId }))) throw new HttpError(404, "Batch not found");
    const tz = env.scheduleTz;
    const [hh, mm] = b.time.split(":").map(Number) as [number, number];
    const days = new Set(b.weekdays);
    const starts: Date[] = [];
    for (let i = 0; i < b.weeks * 7; i++) {
      const dayStart = zonedDayStartUtc(b.startDate, tz);
      const day = new Date(dayStart.getTime() + i * 864e5 + 12 * 3600e3); // noon avoids DST edges
      const ymd = ymdInTz(day, tz);
      const weekday = new Date(`${ymd}T12:00:00Z`).getUTCDay();
      if (!days.has(weekday)) continue;
      starts.push(new Date(zonedDayStartUtc(ymd, tz).getTime() + (hh * 60 + mm) * 60_000));
    }
    if (starts.length === 0) throw new HttpError(400, "No class falls on the chosen days");
    if (starts.length > 200) throw new HttpError(400, "That is more than 200 classes. Choose fewer weeks.");
    const existing = b.skipExisting
      ? new Set((await ClassSession.find({ batch: batchId, startsAt: { $in: starts } }).select("startsAt").lean()).map((s) => s.startsAt.getTime()))
      : new Set<number>();
    const teacher = b.teacher ? await Teacher.findById(b.teacher).lean() : null;
    if (b.teacher && !teacher) throw new HttpError(404, "Teacher not found");
    const docs = starts
      .filter((d) => !existing.has(d.getTime()))
      .map((startsAt, i) => ({
        batch: new mongoose.Types.ObjectId(batchId),
        startsAt,
        durationMinutes: b.durationMinutes,
        subject: b.subject,
        title: b.title.replaceAll("{n}", String(i + 1)),
        teacher: teacher?._id ?? null,
        teacherName: teacher?.name ?? "",
        teacherImageUrl: teacher?.imageUrl ?? "",
      }));
    if (docs.length) await ClassSession.insertMany(docs);
    await writeAdminAudit({
      actorAdminId: req.admin!.id,
      action: "session.bulk_create",
      entityType: "CourseBatch",
      entityId: batchId,
      summary: `${docs.length} classes · ${b.subject}`,
      ip: req.ip,
    });
    res.status(201).json({ created: docs.length, skipped: starts.length - docs.length });
  }),
);

const sessionPatch = sessionCreate.partial();

adminBatchRootRouter.patch(
  "/sessions/:sessionId",
  requirePermission(ADMIN_PERMISSIONS.SCHEDULE_WRITE),
  asyncHandler(async (req, res) => {
    const { sessionId } = req.params;
    if (!mongoose.isValidObjectId(sessionId)) {
      res.status(400).json({ error: "Invalid session id" });
      return;
    }
    const parsed = sessionPatch.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten().fieldErrors });
      return;
    }
    const s = await ClassSession.findById(sessionId);
    if (!s) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    const b = parsed.data;
    if (b.startsAt) s.startsAt = new Date(b.startsAt);
    if (b.durationMinutes != null) s.durationMinutes = b.durationMinutes;
    if (b.subject) s.subject = b.subject;
    if (b.title) s.title = b.title;
    if (b.meetUrl !== undefined) s.meetUrl = b.meetUrl ?? "";
    if (b.statusMicrocopy !== undefined) s.statusMicrocopy = b.statusMicrocopy ?? "";
    if (b.hasAttachments !== undefined) s.hasAttachments = b.hasAttachments;
    if (b.sortOrder !== undefined) s.sortOrder = b.sortOrder;
    if (b.teacherName !== undefined) s.teacherName = b.teacherName ?? "";
    if (b.teacherImageUrl !== undefined) s.teacherImageUrl = b.teacherImageUrl ?? "";
    if (b.teacher !== undefined) {
      s.teacher =
        b.teacher && mongoose.isValidObjectId(b.teacher) ? new mongoose.Types.ObjectId(b.teacher) : null;
    }
    if (s.teacher) {
      await applyTeacherDenorm(s);
    }
    await s.save();

    await writeAdminAudit({
      actorAdminId: req.admin!.id,
      action: "session.update",
      entityType: "ClassSession",
      entityId: sessionId,
      ip: req.ip,
    });
    res.json({ ok: true });
  }),
);

adminBatchRootRouter.delete(
  "/sessions/:sessionId",
  requirePermission(ADMIN_PERMISSIONS.SCHEDULE_WRITE),
  asyncHandler(async (req, res) => {
    const { sessionId } = req.params;
    if (!mongoose.isValidObjectId(sessionId)) {
      res.status(400).json({ error: "Invalid session id" });
      return;
    }
    await ClassSession.findByIdAndDelete(sessionId);
    await writeAdminAudit({
      actorAdminId: req.admin!.id,
      action: "session.delete",
      entityType: "ClassSession",
      entityId: sessionId,
      ip: req.ip,
    });
    res.json({ ok: true });
  }),
);
