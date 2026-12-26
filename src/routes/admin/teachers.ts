import { Router } from "express";
import mongoose from "mongoose";
import { z } from "zod";
import { ADMIN_PERMISSIONS } from "../../constants/adminPermissions.js";
import { requireAdminAuth, requirePermission } from "../../middleware/adminAuth.js";
import { Teacher } from "../../models/Teacher.js";
import { ClassSession } from "../../models/ClassSession.js";
import { CourseTeacher } from "../../models/CourseTeacher.js";
import { handle } from "../../live/http.js";
import { boolFlag, containsRx, escapeRegex, paged, parsePage, phoneDigits, skipOf } from "../../util/paging.js";
import { writeAdminAudit } from "../../services/auditService.js";
import { asyncHandler } from "../../util/asyncHandler.js";
import { normalizeIndianMobile } from "../../util/phone.js";

export const adminTeachersRouter = Router();

adminTeachersRouter.use(requireAdminAuth);

adminTeachersRouter.get(
  "/",
  requirePermission(ADMIN_PERMISSIONS.COURSES_READ),
  handle(async (req, res) => {
    const p = parsePage(req.query, {
      active: boolFlag,
      subject: z.string().trim().max(120).optional(),
      hasPhone: boolFlag,
      courseId: z.string().regex(/^[a-f\d]{24}$/i).optional(),
    });
    const filter: Record<string, unknown> = {};
    if (p.q) {
      const rx = containsRx(p.q)!;
      const digits = phoneDigits(p.q);
      filter.$or = [{ name: rx }, { subjectExpertise: rx }, ...(digits ? [{ phoneE164: new RegExp(digits) }] : [])];
    }
    if (p.active !== undefined) filter.isActive = p.active ? { $ne: false } : false;
    if (p.subject) filter.subjectExpertise = new RegExp(`^${escapeRegex(p.subject)}$`, "i");
    if (p.hasPhone !== undefined) filter.phoneE164 = p.hasPhone ? { $exists: true, $nin: ["", null] } : { $in: ["", null] };
    if (p.courseId) filter._id = { $in: await CourseTeacher.distinct("teacher", { course: p.courseId }) };
    const [total, rows] = await Promise.all([
      Teacher.countDocuments(filter),
      Teacher.find(filter)
        .select("+phoneE164")
        .sort({ displayOrder: 1, createdAt: -1 })
        .skip(skipOf(p))
        .limit(p.limit)
        .lean(),
    ]);
    const ids = rows.map((t) => t._id);
    const [links, upcoming] = await Promise.all([
      CourseTeacher.find({ teacher: { $in: ids } })
        .populate<{ course: { _id: unknown; title: string; marketingTitle?: string } | null }>("course", "title marketingTitle")
        .lean(),
      ClassSession.aggregate<{ _id: unknown; n: number }>([
        { $match: { teacher: { $in: ids }, startsAt: { $gte: new Date() } } },
        { $group: { _id: "$teacher", n: { $sum: 1 } } },
      ]),
    ]);
    const upcomingBy = new Map(upcoming.map((u) => [String(u._id), u.n]));
    res.json(
      paged(
        rows.map((t) => ({
          id: t._id.toString(),
          name: t.name,
          imageUrl: t.imageUrl ?? "",
          bioLine: t.bioLine ?? "",
          subjectExpertise: t.subjectExpertise ?? [],
          modalTagline: t.modalTagline ?? "",
          highlights: t.highlights ?? [],
          displayOrder: t.displayOrder ?? 0,
          isActive: t.isActive !== false,
          phone: t.phoneE164?.replace(/^\+91/, "") ?? "",
          courses: links
            .filter((l) => String(l.teacher) === t._id.toString() && l.course)
            .map((l) => ({ courseId: String(l.course!._id), course: l.course!.marketingTitle || l.course!.title, subject: l.subjectLabel })),
          upcomingClasses: upcomingBy.get(t._id.toString()) ?? 0,
        })),
        total,
        p,
      ),
    );
  }),
);

const teacherBody = z.object({
  name: z.string().min(1).max(200),
  imageUrl: z.string().max(4000).optional(),
  bioLine: z.string().max(280).optional(),
  subjectExpertise: z.array(z.string().max(120)).optional(),
  modalTagline: z.string().max(200).optional(),
  highlights: z.array(z.string().max(200)).max(8).optional(),
  displayOrder: z.number().int().optional(),
  isActive: z.boolean().optional(),
  /** Empty removes studio access. */
  phone: z
    .string()
    .max(20)
    .refine((v) => !v.trim() || normalizeIndianMobile(v).ok, "Enter a valid 10-digit mobile number.")
    .optional(),
});

/** Absent, not empty, when there is no number: the unique index would treat "" as a duplicate. */
function storedPhone(phone: string | undefined): string | undefined {
  const parsed = normalizeIndianMobile(phone ?? "");
  return parsed.ok ? parsed.e164 : undefined;
}

function isDuplicateKey(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { code?: unknown }).code === 11000;
}
const PHONE_TAKEN = "Another teacher already has this mobile number";

adminTeachersRouter.post(
  "/",
  requirePermission(ADMIN_PERMISSIONS.TEACHERS_WRITE),
  asyncHandler(async (req, res) => {
    const parsed = teacherBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten().fieldErrors });
      return;
    }
    const { phone, ...fields } = parsed.data;
    const doc = await Teacher.create({ ...fields, phoneE164: storedPhone(phone) }).catch((e: unknown) => {
      if (isDuplicateKey(e)) return null;
      throw e;
    });
    if (!doc) {
      res.status(409).json({ error: PHONE_TAKEN });
      return;
    }
    await writeAdminAudit({
      actorAdminId: req.admin!.id,
      action: "teacher.create",
      entityType: "Teacher",
      entityId: doc._id.toString(),
      ip: req.ip,
    });
    res.status(201).json({ id: doc._id.toString() });
  }),
);

adminTeachersRouter.patch(
  "/:teacherId",
  requirePermission(ADMIN_PERMISSIONS.TEACHERS_WRITE),
  asyncHandler(async (req, res) => {
    const { teacherId } = req.params;
    if (!mongoose.isValidObjectId(teacherId)) {
      res.status(400).json({ error: "Invalid teacher id" });
      return;
    }
    const parsed = teacherBody.partial().safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten().fieldErrors });
      return;
    }
    const { phone, ...fields } = parsed.data;
    const phoneE164 = storedPhone(phone);
    const change = {
      $set: { ...fields, ...(phoneE164 ? { phoneE164 } : {}) },
      ...(phone !== undefined && !phoneE164 ? { $unset: { phoneE164: 1 } } : {}),
    };
    let updated;
    try {
      updated = await Teacher.findByIdAndUpdate(teacherId, change, { new: true }).lean();
    } catch (e) {
      if (!isDuplicateKey(e)) throw e;
      res.status(409).json({ error: PHONE_TAKEN });
      return;
    }
    if (!updated) {
      res.status(404).json({ error: "Teacher not found" });
      return;
    }
    await writeAdminAudit({
      actorAdminId: req.admin!.id,
      action: "teacher.update",
      entityType: "Teacher",
      entityId: teacherId,
      ip: req.ip,
    });
    res.json({ ok: true });
  }),
);

adminTeachersRouter.delete(
  "/:teacherId",
  requirePermission(ADMIN_PERMISSIONS.TEACHERS_WRITE),
  asyncHandler(async (req, res) => {
    const { teacherId } = req.params;
    if (!mongoose.isValidObjectId(teacherId)) {
      res.status(400).json({ error: "Invalid teacher id" });
      return;
    }
    await Teacher.findByIdAndDelete(teacherId);
    // Course faculty cards would otherwise point at a teacher who no longer exists.
    await CourseTeacher.deleteMany({ teacher: teacherId });
    await writeAdminAudit({
      actorAdminId: req.admin!.id,
      action: "teacher.delete",
      entityType: "Teacher",
      entityId: teacherId,
      ip: req.ip,
    });
    res.json({ ok: true });
  }),
);
