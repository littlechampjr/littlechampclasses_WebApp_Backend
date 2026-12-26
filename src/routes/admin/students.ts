import { Router } from "express";
import mongoose from "mongoose";
import { z } from "zod";
import { ADMIN_PERMISSIONS } from "../../constants/adminPermissions.js";
import { LearningDay } from "../../learn/models.js";
import { learningStreak } from "../../learn/streak.js";
import { handle } from "../../live/http.js";
import { LiveAttendance, LiveClass, LiveMessage, LivePollAnswer } from "../../live/models.js";
import { HttpError, phaseOf } from "../../live/service.js";
import { requireAdminAuth, requirePermission } from "../../middleware/adminAuth.js";
import { BookDemoEnrollment } from "../../models/BookDemoEnrollment.js";
import { ClassSession } from "../../models/ClassSession.js";
import { CourseBatch } from "../../models/CourseBatch.js";
import { CoursePurchase } from "../../models/CoursePurchase.js";
import { Enrollment } from "../../models/Enrollment.js";
import { Feedback } from "../../models/Feedback.js";
import { LeadActivity, LeadState } from "../../models/LeadCrm.js";
import { TestAttempt } from "../../models/TestAttempt.js";
import { User } from "../../models/User.js";
import { deleteLearner } from "../../services/deleteLearner.js";
import { Doubt } from "../../support/models.js";
import { boolFlag, containsRx, paged, parsePage, phoneDigits, skipOf } from "../../util/paging.js";
import { normalizeIndianMobile } from "../../util/phone.js";
import {
  audit,
  batchLabel,
  courseName,
  iso,
  latest,
  oid,
  rupees,
  withBatchCourse,
  type BatchInfo,
  type CourseInfo,
} from "./shared.js";

export const adminStudentsRouter = Router();
adminStudentsRouter.use(requireAdminAuth);

const canRead = requirePermission(ADMIN_PERMISSIONS.STUDENTS_READ);
const canWrite = requirePermission(ADMIN_PERMISSIONS.STUDENTS_WRITE);

const SOURCES = ["book_demo", "program", "admin"] as const;

/** Last time a child did anything we record: class, test, Fun Zone video, doubt. */
async function lastActiveByUser(ids: mongoose.Types.ObjectId[]) {
  const max = (model: mongoose.Model<any>, field: string, match: Record<string, unknown> = {}) =>
    model.aggregate<{ _id: mongoose.Types.ObjectId; at: Date }>([
      { $match: { user: { $in: ids }, ...match } },
      { $group: { _id: "$user", at: { $max: `$${field}` } } },
    ]);
  const rows = await Promise.all([
    max(LiveAttendance, "lastSeenAt"),
    max(TestAttempt, "updatedAt"),
    max(LearningDay, "updatedAt"),
    max(Doubt, "createdAt"),
  ]);
  const out = new Map<string, Date>();
  for (const list of rows)
    for (const r of list) {
      const k = String(r._id);
      if (!out.get(k) || out.get(k)! < r.at) out.set(k, r.at);
    }
  return out;
}

adminStudentsRouter.get(
  "/",
  canRead,
  handle(async (req, res) => {
    const p = parsePage(req.query, {
      grade: z.coerce.number().int().min(1).max(12).optional(),
      enrolled: boolFlag,
      source: z.enum(SOURCES).optional(),
      batchId: z.string().regex(/^[a-f\d]{24}$/i).optional(),
      sort: z.enum(["newest", "oldest", "name"]).default("newest"),
    });
    const filter: Record<string, unknown> = {};
    const and: Record<string, unknown>[] = [];
    if (p.q) {
      const rx = containsRx(p.q)!;
      const digits = phoneDigits(p.q);
      and.push({ $or: [{ childName: rx }, ...(digits ? [{ phoneE164: new RegExp(digits) }] : [])] });
    }
    if (p.grade) filter.childGrade = p.grade;
    if (p.enrolled !== undefined || p.source || p.batchId) {
      const match: Record<string, unknown> = { status: "active" };
      if (p.source) match.source = p.source;
      if (p.batchId) match.batch = oid(p.batchId);
      const ids = await Enrollment.distinct("user", match);
      and.push({ _id: p.enrolled === false && !p.source && !p.batchId ? { $nin: ids } : { $in: ids } });
    }
    if (and.length) filter.$and = and;
    const sort: Record<string, 1 | -1> =
      p.sort === "name" ? { childName: 1, _id: 1 } : p.sort === "oldest" ? { createdAt: 1 } : { createdAt: -1 };

    const [total, rows] = await Promise.all([
      User.countDocuments(filter),
      User.find(filter).sort(sort).skip(skipOf(p)).limit(p.limit).lean(),
    ]);
    const ids = rows.map((u) => u._id);
    const [enrollments, active] = await Promise.all([
      Enrollment.find({ user: { $in: ids }, status: "active" }).populate<{ batch: BatchInfo }>(withBatchCourse).lean(),
      lastActiveByUser(ids),
    ]);
    res.json(
      paged(
        rows.map((u) => {
          const mine = enrollments.filter((e) => String(e.user) === u._id.toString());
          const courses = new Set(mine.map((e) => String(e.batch?.course?._id ?? e.batch?._id)));
          return {
            id: u._id.toString(),
            name: u.childName || "",
            phone: u.phoneE164,
            grade: u.childGrade ?? null,
            profileComplete: Boolean(u.profileComplete),
            joinedAt: u.createdAt.toISOString(),
            lastActiveAt: latest(active.get(u._id.toString())),
            programs: mine.map((e) => batchLabel(e.batch)),
            courseCount: courses.size,
            sources: [...new Set(mine.map((e) => e.source))],
          };
        }),
        total,
        p,
      ),
    );
  }),
);

/** Adds a child who paid outside the website, e.g. by bank transfer. */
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
    await audit(req, "student.create", "User", String(user._id));
    res.status(201).json({ id: String(user._id) });
  }),
);

async function loadUser(id: string | undefined) {
  const user = mongoose.isValidObjectId(id) ? await User.findById(id).lean() : null;
  if (!user) throw new HttpError(404, "Student not found");
  return user;
}

/** Everything about one child on one screen: programs, money, classes, tests, support, sales calls. */
adminStudentsRouter.get(
  "/:id",
  canRead,
  handle(async (req, res) => {
    const user = await loadUser(req.params.id);
    const mine = { user: user._id };
    const [
      enrollments,
      attendance,
      answers,
      correct,
      messages,
      attempts,
      purchases,
      bookings,
      doubts,
      doubtsTotal,
      feedback,
      streak,
      active,
      funDays,
    ] = await Promise.all([
      Enrollment.find(mine).populate<{ batch: (BatchInfo & { startsAt?: Date; endsAt?: Date; isActive?: boolean }) | null }>(withBatchCourse).sort({ purchasedAt: -1 }).lean(),
      LiveAttendance.find(mine).select("secondsPresent").lean(),
      LivePollAnswer.countDocuments(mine),
      LivePollAnswer.countDocuments({ ...mine, correct: true }),
      LiveMessage.countDocuments(mine),
      TestAttempt.find({ ...mine, status: "submitted" }).select("result.accuracyPct").lean(),
      CoursePurchase.find(mine)
        .populate<{ course: CourseInfo }>("course", "title marketingTitle")
        .populate<{ batch: { code: string } | null }>("batch", "code")
        .sort({ createdAt: -1 })
        .lean(),
      BookDemoEnrollment.find({ phoneE164: user.phoneE164 })
        .populate<{ course: CourseInfo }>("course", "title marketingTitle")
        .populate<{ batch: { code: string } | null }>("batch", "code")
        .sort({ createdAt: -1 })
        .lean(),
      Doubt.find(mine).sort({ createdAt: -1 }).limit(5).lean(),
      Doubt.countDocuments(mine),
      Feedback.find(mine).sort({ createdAt: -1 }).limit(5).lean(),
      learningStreak(user._id),
      lastActiveByUser([user._id]),
      LearningDay.find(mine).select("videoSeconds").lean(),
    ]);
    const states = await LeadState.find({ kind: "book_demo", ref: { $in: bookings.map((b) => b._id) } }).lean();
    const stateBy = new Map(states.map((s) => [String(s.ref), s]));

    const batchIds = enrollments.filter((e) => e.status === "active" && e.batch).map((e) => e.batch!._id);
    const next = await ClassSession.findOne({ batch: { $in: batchIds }, startsAt: { $gte: new Date(Date.now() - 60 * 60_000) } })
      .populate<{ batch: BatchInfo }>(withBatchCourse)
      .sort({ startsAt: 1 })
      .lean();

    const pct = attempts.map((t) => t.result?.accuracyPct ?? 0);
    const paidPurchases = purchases.filter((p) => p.status === "paid");
    const paidBookings = bookings.filter((b) => b.status === "paid");
    res.json({
      id: user._id.toString(),
      name: user.childName || "",
      phone: user.phoneE164,
      grade: user.childGrade ?? null,
      learningGoal: user.learningGoal ?? "",
      profileComplete: Boolean(user.profileComplete),
      joinedAt: user.createdAt.toISOString(),
      lastActiveAt: latest(active.get(user._id.toString())),
      enrollments: enrollments.map((e) => ({
        id: e._id.toString(),
        batchId: e.batch ? String(e.batch._id) : "",
        courseId: e.batch?.course ? String(e.batch.course._id) : "",
        course: courseName(e.batch?.course ?? null),
        batchCode: e.batch?.code ?? "",
        label: batchLabel(e.batch),
        status: e.status,
        source: e.source,
        since: e.purchasedAt.toISOString(),
        batchStartsAt: iso(e.batch?.startsAt),
        batchEndsAt: iso(e.batch?.endsAt),
      })),
      stats: {
        classesAttended: attendance.length,
        minutes: Math.round(attendance.reduce((n, a) => n + a.secondsPresent, 0) / 60),
        pollsAnswered: answers,
        pollsCorrect: correct,
        chatMessages: messages,
        testsTaken: pct.length,
        testAccuracyPct: pct.length ? Math.round(pct.reduce((a, b) => a + b, 0) / pct.length) : null,
        funZoneMinutes: Math.round(funDays.reduce((n, d) => n + (d.videoSeconds ?? 0), 0) / 60),
        doubtsAsked: doubtsTotal,
        totalPaidRupees: rupees(
          paidPurchases.reduce((n, p) => n + p.amountPaise, 0) + paidBookings.reduce((n, b) => n + b.amountPaise, 0),
        ),
      },
      streak,
      nextClass: next
        ? {
            id: next._id.toString(),
            title: next.title,
            subject: next.subject,
            teacherName: next.teacherName ?? "",
            startsAt: next.startsAt.toISOString(),
            durationMinutes: next.durationMinutes,
            batch: batchLabel(next.batch),
          }
        : null,
      payments: [
        ...purchases.map((p) => ({
          id: p._id.toString(),
          kind: "program" as const,
          course: courseName(p.course),
          batchCode: p.batch?.code ?? "",
          amountRupees: rupees(p.amountPaise),
          listRupees: rupees(p.listPricePaise),
          status: p.status,
          coupon: p.couponCode ?? "",
          orderId: p.razorpayOrderId ?? "",
          paymentId: p.razorpayPaymentId ?? "",
          at: p.createdAt.toISOString(),
        })),
        ...bookings.map((b) => ({
          id: b._id.toString(),
          kind: "demo" as const,
          course: courseName(b.course),
          batchCode: b.batch?.code ?? "",
          amountRupees: rupees(b.amountPaise),
          listRupees: rupees(b.amountPaise),
          status: b.status,
          coupon: "",
          orderId: b.razorpayOrderId ?? "",
          paymentId: b.razorpayPaymentId ?? "",
          at: b.createdAt.toISOString(),
        })),
      ].sort((a, b) => b.at.localeCompare(a.at)),
      bookings: bookings.map((b) => ({
        id: b._id.toString(),
        course: courseName(b.course),
        batchCode: b.batch?.code ?? "",
        grade: b.grade,
        status: b.status,
        amountRupees: rupees(b.amountPaise),
        at: b.createdAt.toISOString(),
        callStatus: stateBy.get(b._id.toString())?.callStatus ?? "new",
        nextFollowUpAt: iso(stateBy.get(b._id.toString())?.nextFollowUpAt),
      })),
      doubts: doubts.map((d) => ({
        id: d._id.toString(),
        subject: d.subject,
        text: d.text,
        answered: Boolean(d.answeredAt),
        askedAt: d.createdAt.toISOString(),
      })),
      feedback: feedback.map((f) => ({
        id: f._id.toString(),
        rating: f.rating,
        status: f.status,
        at: f.createdAt.toISOString(),
      })),
    });
  }),
);

/** Classes of the child's batches, with whether they came and for how long. */
adminStudentsRouter.get(
  "/:id/classes",
  canRead,
  handle(async (req, res) => {
    const user = await loadUser(req.params.id);
    const p = parsePage(req.query, { when: z.enum(["upcoming", "past"]).default("upcoming") });
    const enrolled = await Enrollment.find({ user: user._id, ...(p.when === "upcoming" ? { status: "active" } : {}) })
      .select("batch")
      .lean();
    const now = new Date();
    const filter = {
      batch: { $in: enrolled.map((e) => e.batch) },
      startsAt: p.when === "upcoming" ? { $gte: new Date(now.getTime() - 2 * 60 * 60_000) } : { $lt: now },
    };
    const [total, rows] = await Promise.all([
      ClassSession.countDocuments(filter),
      ClassSession.find(filter)
        .populate<{ batch: BatchInfo }>(withBatchCourse)
        .sort({ startsAt: p.when === "upcoming" ? 1 : -1 })
        .skip(skipOf(p))
        .limit(p.limit)
        .lean(),
    ]);
    const ids = rows.map((s) => s._id);
    const [lives, att] = await Promise.all([
      LiveClass.find({ session: { $in: ids } }).lean(),
      LiveAttendance.find({ session: { $in: ids }, user: user._id }).lean(),
    ]);
    const liveBy = new Map(lives.map((l) => [String(l.session), l]));
    const attBy = new Map(att.map((a) => [String(a.session), a]));
    res.json(
      paged(
        rows.map((s) => {
          const id = s._id.toString();
          const live = liveBy.get(id);
          const a = attBy.get(id);
          return {
            id,
            title: s.title,
            subject: s.subject,
            teacherName: s.teacherName ?? "",
            startsAt: s.startsAt.toISOString(),
            durationMinutes: s.durationMinutes,
            batch: batchLabel(s.batch),
            phase: phaseOf(s, live),
            held: Boolean(live?.startedAt),
            attended: Boolean(a),
            minutes: a ? Math.round(a.secondsPresent / 60) : 0,
            rating: a?.rating ?? null,
            hasRecording: Boolean(live?.recordingUrl),
          };
        }),
        total,
        p,
      ),
    );
  }),
);

/** Tests, homework quizzes and daily challenges the child has taken. */
adminStudentsRouter.get(
  "/:id/tests",
  canRead,
  handle(async (req, res) => {
    const user = await loadUser(req.params.id);
    const p = parsePage(req.query);
    const filter = { user: user._id };
    const [total, rows] = await Promise.all([
      TestAttempt.countDocuments(filter),
      TestAttempt.find(filter)
        .populate<{ test: { title: string; kind?: string; subject?: string; dailyOn?: string | null } | null }>(
          "test",
          "title kind subject dailyOn",
        )
        .sort({ createdAt: -1 })
        .skip(skipOf(p))
        .limit(p.limit)
        .lean(),
    ]);
    res.json(
      paged(
        rows.map((t) => ({
          id: t._id.toString(),
          title: t.test?.title ?? "Deleted test",
          kind: t.test?.kind ?? "test",
          subject: t.test?.subject ?? "",
          status: t.status,
          score: t.result?.totalScore ?? null,
          maxScore: t.result?.maxScore ?? null,
          accuracyPct: t.result?.accuracyPct ?? null,
          timeTakenSec: t.result?.timeTakenSec ?? null,
          startedAt: t.startedAt.toISOString(),
          submittedAt: iso(t.submittedAt),
        })),
        total,
        p,
      ),
    );
  }),
);

type TimelineEvent = { at: string; type: string; title: string; detail: string };

/**
 * One feed of everything that happened for this family, newest first.
 * Each source is read only as deep as the page needs, then merged.
 */
adminStudentsRouter.get(
  "/:id/timeline",
  canRead,
  handle(async (req, res) => {
    const user = await loadUser(req.params.id);
    const p = parsePage(req.query);
    const depth = p.page * p.limit;
    const mine = { user: user._id };
    const phone = { phoneE164: user.phoneE164 };
    const [enr, buys, books, att, tests, doubts, fb, fun, calls, counts] = await Promise.all([
      Enrollment.find(mine).populate<{ batch: BatchInfo }>(withBatchCourse).sort({ purchasedAt: -1 }).limit(depth).lean(),
      CoursePurchase.find(mine).populate<{ course: CourseInfo }>("course", "title marketingTitle").sort({ createdAt: -1 }).limit(depth).lean(),
      BookDemoEnrollment.find(phone).populate<{ course: CourseInfo }>("course", "title marketingTitle").sort({ createdAt: -1 }).limit(depth).lean(),
      LiveAttendance.find(mine).sort({ firstJoinedAt: -1 }).limit(depth).lean(),
      TestAttempt.find({ ...mine, status: "submitted" })
        .populate<{ test: { title: string; kind?: string } | null }>("test", "title kind")
        .sort({ submittedAt: -1 })
        .limit(depth)
        .lean(),
      Doubt.find(mine).sort({ createdAt: -1 }).limit(depth).lean(),
      Feedback.find(mine).sort({ createdAt: -1 }).limit(depth).lean(),
      LearningDay.find({ ...mine, videoSeconds: { $gt: 0 } }).sort({ ymd: -1 }).limit(depth).lean(),
      LeadActivity.find(phone).sort({ createdAt: -1 }).limit(depth).lean(),
      Promise.all([
        Enrollment.countDocuments(mine),
        CoursePurchase.countDocuments(mine),
        BookDemoEnrollment.countDocuments(phone),
        LiveAttendance.countDocuments(mine),
        TestAttempt.countDocuments({ ...mine, status: "submitted" }),
        Doubt.countDocuments(mine),
        Feedback.countDocuments(mine),
        LearningDay.countDocuments({ ...mine, videoSeconds: { $gt: 0 } }),
        LeadActivity.countDocuments(phone),
      ]),
    ]);
    const sessions = await ClassSession.find({ _id: { $in: att.map((a) => a.session) } }).select("title subject").lean();
    const sessionBy = new Map(sessions.map((s) => [String(s._id), s]));

    const events: TimelineEvent[] = [
      { at: user.createdAt.toISOString(), type: "signup", title: "Signed up", detail: user.phoneE164 },
      ...enr.map((e) => ({
        at: e.purchasedAt.toISOString(),
        type: "enrolment",
        title: e.status === "active" ? "Joined a program" : "Program access stopped",
        detail: `${batchLabel(e.batch)} · ${e.source === "admin" ? "added by admin" : e.source === "book_demo" ? "demo booking" : "purchase"}`,
      })),
      ...buys.map((b) => ({
        at: b.createdAt.toISOString(),
        type: "payment",
        title: b.status === "paid" ? `Paid ₹${rupees(b.amountPaise).toLocaleString("en-IN")}` : `Payment ${b.status}`,
        detail: courseName(b.course),
      })),
      ...books.map((b) => ({
        at: b.createdAt.toISOString(),
        type: "booking",
        title: b.status === "paid" ? `Booked a demo (paid ₹${rupees(b.amountPaise)})` : `Demo booking ${b.status.replace("_", " ")}`,
        detail: `${courseName(b.course)} · Class ${b.grade}`,
      })),
      ...att.map((a) => {
        const s = sessionBy.get(String(a.session));
        return {
          at: a.firstJoinedAt.toISOString(),
          type: "class",
          title: "Attended a live class",
          detail: `${s ? `${s.subject} · ${s.title}` : "Deleted class"} · ${Math.round(a.secondsPresent / 60)} min`,
        };
      }),
      ...tests.map((t) => ({
        at: (t.submittedAt ?? t.updatedAt).toISOString(),
        type: "test",
        title: t.test?.kind === "daily" ? "Played the Daily Challenge" : "Submitted a test",
        detail: `${t.test?.title ?? "Deleted test"} · ${t.result?.totalScore ?? 0}/${t.result?.maxScore ?? 0}`,
      })),
      ...doubts.map((d) => ({
        at: d.createdAt.toISOString(),
        type: "doubt",
        title: d.answeredAt ? "Asked a doubt (answered)" : "Asked a doubt",
        detail: `${d.subject}: ${d.text.slice(0, 120)}`,
      })),
      ...fb.map((f) => ({ at: f.createdAt.toISOString(), type: "feedback", title: `Gave feedback ${"★".repeat(f.rating)}`, detail: f.status })),
      ...fun.map((d) => ({
        at: (d.updatedAt as Date).toISOString(),
        type: "fun_zone",
        title: "Watched Fun Zone videos",
        detail: `${Math.max(1, Math.round((d.videoSeconds ?? 0) / 60))} min on ${d.ymd}`,
      })),
      ...calls.map((c) => ({
        at: c.createdAt.toISOString(),
        type: "call",
        title: c.callStatus ? `Sales call: ${c.callStatus.replace("_", " ")}` : "Sales note",
        detail: [c.note, c.adminEmail].filter(Boolean).join(" · "),
      })),
    ].sort((a, b) => b.at.localeCompare(a.at));

    const total = 1 + counts.reduce((a, b) => a + b, 0);
    res.json(paged(events.slice(skipOf(p), skipOf(p) + p.limit), total, p));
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
    await audit(req, "student.update", "User", String(user._id));
    res.json({ ok: true });
  }),
);

adminStudentsRouter.delete(
  "/:id",
  canWrite,
  handle(async (req, res) => {
    const user = await loadUser(req.params.id);
    await deleteLearner(String(user._id));
    await audit(req, "student.delete", "User", String(user._id));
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
    await audit(req, active ? "student.enrol" : "student.unenrol", "User", String(user._id), batchId);
    res.json({ ok: true });
  }),
);
