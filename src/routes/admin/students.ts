import { Router } from "express";
import mongoose from "mongoose";
import { z } from "zod";
import { ADMIN_PERMISSIONS } from "../../constants/adminPermissions.js";
import { handle } from "../../live/http.js";
import { LiveAttendance, LiveMessage, LivePollAnswer } from "../../live/models.js";
import { HttpError } from "../../live/service.js";
import { requireAdminAuth, requirePermission } from "../../middleware/adminAuth.js";
import { CourseBatch } from "../../models/CourseBatch.js";
import { CoursePurchase } from "../../models/CoursePurchase.js";
import { Enrollment } from "../../models/Enrollment.js";
import { TestAttempt } from "../../models/TestAttempt.js";
import { User } from "../../models/User.js";
import { writeAdminAudit } from "../../services/auditService.js";
import { deleteLearner } from "../../services/deleteLearner.js";
import { normalizeIndianMobile } from "../../util/phone.js";

export const adminStudentsRouter = Router();
adminStudentsRouter.use(requireAdminAuth);

const canRead = requirePermission(ADMIN_PERMISSIONS.STUDENTS_READ);
const canWrite = requirePermission(ADMIN_PERMISSIONS.STUDENTS_WRITE);

type BatchInfo = { _id: unknown; code: string; course: { title: string; marketingTitle?: string } | null } | null;
const label = (b: BatchInfo) => (b ? `${b.course?.marketingTitle || b.course?.title || "Program"} · ${b.code}` : "Deleted batch");
const withCourse = { path: "batch", select: "code course", populate: { path: "course", select: "title marketingTitle" } };

adminStudentsRouter.get(
  "/",
  canRead,
  handle(async (req, res) => {
    const q = z
      .object({ page: z.coerce.number().int().min(1).default(1), search: z.string().trim().max(100).default("") })
      .safeParse(req.query);
    if (!q.success) throw new HttpError(400, "Invalid search");
    const text = q.data.search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const filter = text ? { $or: [{ childName: new RegExp(text, "i") }, { phoneE164: new RegExp(text) }] } : {};
    const [total, rows] = await Promise.all([
      User.countDocuments(filter),
      User.find(filter)
        .sort({ createdAt: -1 })
        .skip((q.data.page - 1) * 20)
        .limit(20)
        .lean(),
    ]);
    const enrollments = await Enrollment.find({ user: { $in: rows.map((u) => u._id) }, status: "active" })
      .populate<{ batch: BatchInfo }>(withCourse)
      .lean();
    res.json({
      total,
      students: rows.map((u) => ({
        id: u._id.toString(),
        name: u.childName || "",
        phone: u.phoneE164,
        grade: u.childGrade ?? null,
        joinedAt: u.createdAt.toISOString(),
        programs: enrollments.filter((e) => String(e.user) === u._id.toString()).map((e) => label(e.batch)),
      })),
    });
  }),
);

/** Adds a child who paid outside the website, e.g. by bank transfer. Reuses the account if the number exists. */
adminStudentsRouter.post(
  "/",
  canWrite,
  handle(async (req, res) => {
    const parsed = z
      .object({ phone: z.string(), name: z.string().trim().min(1).max(120), grade: z.number().int().min(1).max(8) })
      .safeParse(req.body);
    const phone = parsed.success ? normalizeIndianMobile(parsed.data.phone) : null;
    if (!parsed.success || !phone?.ok) throw new HttpError(400, "Enter a name, class and 10-digit mobile number");
    if (await User.exists({ phoneE164: phone.e164 })) throw new HttpError(409, "A student with this number already exists");
    const user = await User.create({
      phoneE164: phone.e164,
      childName: parsed.data.name,
      childGrade: parsed.data.grade,
      profileComplete: true,
    });
    await writeAdminAudit({ actorAdminId: req.admin!.id, action: "student.create", entityType: "User", entityId: String(user._id), ip: req.ip });
    res.status(201).json({ id: String(user._id) });
  }),
);

async function loadUser(id: string | undefined) {
  const user = mongoose.isValidObjectId(id) ? await User.findById(id).lean() : null;
  if (!user) throw new HttpError(404, "Student not found");
  return user;
}

adminStudentsRouter.get(
  "/:id",
  canRead,
  handle(async (req, res) => {
    const user = await loadUser(req.params.id);
    const mine = { user: user._id };
    const [enrollments, attendance, answers, correct, messages, attempts, payments] = await Promise.all([
      Enrollment.find(mine).populate<{ batch: BatchInfo }>(withCourse).sort({ purchasedAt: -1 }).lean(),
      LiveAttendance.find(mine).select("secondsPresent").lean(),
      LivePollAnswer.countDocuments(mine),
      LivePollAnswer.countDocuments({ ...mine, correct: true }),
      LiveMessage.countDocuments(mine),
      TestAttempt.find({ ...mine, status: "submitted" }).select("result.accuracyPct").lean(),
      CoursePurchase.find({ ...mine, status: "paid" })
        .populate<{ course: { title: string } | null }>("course", "title")
        .sort({ createdAt: -1 })
        .lean(),
    ]);
    const pct = attempts.map((t) => t.result?.accuracyPct ?? 0);
    res.json({
      id: user._id.toString(),
      name: user.childName || "",
      phone: user.phoneE164,
      grade: user.childGrade ?? null,
      enrollments: enrollments.map((e) => ({
        id: e._id.toString(),
        batchId: e.batch ? String(e.batch._id) : "",
        label: label(e.batch),
        status: e.status,
        source: e.source,
        since: e.purchasedAt.toISOString(),
      })),
      stats: {
        classesAttended: attendance.length,
        minutes: Math.round(attendance.reduce((n, a) => n + a.secondsPresent, 0) / 60),
        pollsAnswered: answers,
        pollsCorrect: correct,
        chatMessages: messages,
        testsTaken: pct.length,
        testAccuracyPct: pct.length ? Math.round(pct.reduce((a, b) => a + b, 0) / pct.length) : null,
      },
      payments: payments.map((p) => ({
        id: p._id.toString(),
        course: p.course?.title ?? "Deleted course",
        amountRupees: p.amountPaise / 100,
        coupon: p.couponCode ?? "",
        paymentId: p.razorpayPaymentId ?? "",
        at: p.createdAt.toISOString(),
      })),
    });
  }),
);

adminStudentsRouter.patch(
  "/:id",
  canWrite,
  handle(async (req, res) => {
    const parsed = z
      .object({ name: z.string().trim().min(1).max(120), grade: z.number().int().min(1).max(8) })
      .safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "Enter a name and class");
    const user = await loadUser(req.params.id);
    await User.updateOne({ _id: user._id }, { $set: { childName: parsed.data.name, childGrade: parsed.data.grade } });
    await writeAdminAudit({ actorAdminId: req.admin!.id, action: "student.update", entityType: "User", entityId: String(user._id), ip: req.ip });
    res.json({ ok: true });
  }),
);

adminStudentsRouter.delete(
  "/:id",
  canWrite,
  handle(async (req, res) => {
    const user = await loadUser(req.params.id);
    await deleteLearner(String(user._id));
    await writeAdminAudit({ actorAdminId: req.admin!.id, action: "student.delete", entityType: "User", entityId: String(user._id), ip: req.ip });
    res.json({ ok: true });
  }),
);

/** Gives or takes back access to a batch. */
adminStudentsRouter.put(
  "/:id/enrollments",
  canWrite,
  handle(async (req, res) => {
    const parsed = z.object({ batchId: z.string(), active: z.boolean() }).safeParse(req.body);
    if (!parsed.success || !mongoose.isValidObjectId(parsed.data.batchId)) throw new HttpError(400, "Choose a batch");
    const { batchId, active } = parsed.data;
    const user = await loadUser(req.params.id);
    if (!(await CourseBatch.exists({ _id: batchId }))) throw new HttpError(404, "Batch not found");
    await Enrollment.updateOne(
      { user: user._id, batch: batchId },
      { $set: { status: active ? "active" : "cancelled" }, $setOnInsert: { source: "admin", purchasedAt: new Date() } },
      { upsert: active },
    );
    await writeAdminAudit({
      actorAdminId: req.admin!.id,
      action: active ? "student.enrol" : "student.unenrol",
      entityType: "User",
      entityId: String(user._id),
      summary: batchId,
      ip: req.ip,
    });
    res.json({ ok: true });
  }),
);
