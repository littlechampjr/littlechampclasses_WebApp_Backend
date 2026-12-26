import { Router } from "express";
import mongoose from "mongoose";
import { z } from "zod";
import { ADMIN_PERMISSIONS } from "../../constants/adminPermissions.js";
import { requireAdminAuth, requirePermission } from "../../middleware/adminAuth.js";
import { AdminAuditLog } from "../../models/AdminAuditLog.js";
import { BookDemoEnrollment } from "../../models/BookDemoEnrollment.js";
import { Course } from "../../models/Course.js";
import { CoursePurchase } from "../../models/CoursePurchase.js";
import { Enrollment } from "../../models/Enrollment.js";
import { User } from "../../models/User.js";
import { asyncHandler } from "../../util/asyncHandler.js";
import { env } from "../../env.js";
import { handle } from "../../live/http.js";
import { LiveClass } from "../../live/models.js";
import { phaseOf } from "../../live/service.js";
import { Admin } from "../../models/Admin.js";
import { ClassSession } from "../../models/ClassSession.js";
import { containsRx, escapeRegex, paged, parsePage, skipOf } from "../../util/paging.js";
import { todayYmd, zonedDayEndExclusiveUtc, zonedDayStartUtc } from "../../util/scheduleTime.js";
import { leadSummary } from "./leads.js";
import { batchLabel, withBatchCourse, type BatchInfo } from "./shared.js";

export const adminDashboardRouter = Router();

adminDashboardRouter.use(requireAdminAuth);

adminDashboardRouter.get(
  "/metrics/summary",
  requirePermission(ADMIN_PERMISSIONS.METRICS_READ),
  asyncHandler(async (_req, res) => {
    const paidDistinct = await CoursePurchase.distinct("user", { status: "paid" });
    const paidOidList = paidDistinct
      .filter((id) => mongoose.isValidObjectId(String(id)))
      .map((id) => new mongoose.Types.ObjectId(String(id)));

    const paidAgg = await CoursePurchase.aggregate<{ n: number }>([
      { $match: { status: "paid" } },
      { $group: { _id: "$user" } },
      { $count: "n" },
    ]);
    const paidUsers = paidAgg[0]?.n ?? 0;

    const [totalUsers, unpaidUsers, demoCount, activeCourses] = await Promise.all([
      User.countDocuments({}),
      User.countDocuments(
        paidOidList.length === 0 ? {} : { _id: { $nin: paidOidList } },
      ),
      BookDemoEnrollment.countDocuments({
        status: { $in: ["otp_verified", "payment_pending", "paid"] },
      }),
      Course.countDocuments({
        isActive: true,
        status: { $nin: ["draft"] },
      }),
    ]);

    res.json({
      totalUsers,
      paidUsers,
      unpaidUsers,
      demoEnrolledUsers: demoCount,
      activeCourses,
    });
  }),
);

const rangeSchema = z.object({
  from: z.coerce.date(),
  to: z.coerce.date(),
});

adminDashboardRouter.get(
  "/metrics/enrollments-timeseries",
  requirePermission(ADMIN_PERMISSIONS.METRICS_READ),
  asyncHandler(async (req, res) => {
    const parsed = rangeSchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: "from and to must be valid dates (ISO)" });
      return;
    }
    const { from, to } = parsed.data;
    if (from.getTime() > to.getTime()) {
      res.status(400).json({ error: "from must be before to" });
      return;
    }

    const pipeline: mongoose.PipelineStage[] = [
      {
        $match: {
          createdAt: { $gte: from, $lte: to },
        },
      },
      {
        $group: {
          _id: {
            y: { $year: "$createdAt" },
            m: { $month: "$createdAt" },
            d: { $dayOfMonth: "$createdAt" },
          },
          count: { $sum: 1 },
        },
      },
      { $sort: { "_id.y": 1 as const, "_id.m": 1 as const, "_id.d": 1 as const } },
    ];

    const rows = await Enrollment.aggregate<{ _id: { y: number; m: number; d: number }; count: number }>(
      pipeline,
    );

    res.json({
      points: rows.map((r) => ({
        date: `${String(r._id.y).padStart(4, "0")}-${String(r._id.m).padStart(2, "0")}-${String(r._id.d).padStart(2, "0")}`,
        count: r.count,
      })),
    });
  }),
);

adminDashboardRouter.get(
  "/metrics/revenue-timeseries",
  requirePermission(ADMIN_PERMISSIONS.METRICS_READ),
  asyncHandler(async (req, res) => {
    const parsed = rangeSchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: "from and to must be valid dates (ISO)" });
      return;
    }
    const { from, to } = parsed.data;
    if (from.getTime() > to.getTime()) {
      res.status(400).json({ error: "from must be before to" });
      return;
    }

    const pipeline: mongoose.PipelineStage[] = [
      {
        $match: {
          status: "paid",
          createdAt: { $gte: from, $lte: to },
        },
      },
      {
        $group: {
          _id: {
            y: { $year: "$createdAt" },
            m: { $month: "$createdAt" },
            d: { $dayOfMonth: "$createdAt" },
          },
          amountPaise: { $sum: "$amountPaise" },
        },
      },
      { $sort: { "_id.y": 1 as const, "_id.m": 1 as const, "_id.d": 1 as const } },
    ];

    const rows = await CoursePurchase.aggregate<{
      _id: { y: number; m: number; d: number };
      amountPaise: number;
    }>(pipeline);

    res.json({
      points: rows.map((r) => ({
        date: `${String(r._id.y).padStart(4, "0")}-${String(r._id.m).padStart(2, "0")}-${String(r._id.d).padStart(2, "0")}`,
        amountPaise: r.amountPaise,
        amountRupees: r.amountPaise / 100,
      })),
    });
  }),
);

const pagination = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional().default(20),
  cursor: z.string().optional(),
});

adminDashboardRouter.get(
  "/activity/recent-enrollments",
  requirePermission(ADMIN_PERMISSIONS.ACTIVITY_READ),
  asyncHandler(async (req, res) => {
    const parsed = pagination.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten().fieldErrors });
      return;
    }
    const { limit, cursor } = parsed.data;
    const filter: Record<string, unknown> = {};
    if (cursor && mongoose.isValidObjectId(cursor)) {
      filter._id = { $lt: new mongoose.Types.ObjectId(cursor) };
    }

    const rows = await Enrollment.find(filter)
      .sort({ _id: -1 })
      .limit(limit + 1)
      .populate({ path: "user", select: "phoneE164 childName" })
      .populate({ path: "batch", select: "code course", populate: { path: "course", select: "title slug" } })
      .lean();

    const slice = rows.slice(0, limit);
    const nextCursor = rows.length > limit ? String(rows[limit]!._id) : null;

    res.json({
      items: slice.map((e) => ({
        id: e._id.toString(),
        createdAt: e.createdAt,
        userId: String(e.user),
        userPhone: (e.user as { phoneE164?: string } | null)?.phoneE164 ?? "",
        childName: (e.user as { childName?: string } | null)?.childName ?? "",
        batchCode: (e.batch as { code?: string } | null)?.code ?? "",
        courseTitle: (e.batch as { course?: { title?: string } } | null)?.course?.title ?? "",
      })),
      nextCursor,
    });
  }),
);

adminDashboardRouter.get(
  "/activity/recent-payments",
  requirePermission(ADMIN_PERMISSIONS.ACTIVITY_READ),
  asyncHandler(async (req, res) => {
    const parsed = pagination.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten().fieldErrors });
      return;
    }
    const { limit, cursor } = parsed.data;
    const filter: Record<string, unknown> = { status: "paid" };
    if (cursor && mongoose.isValidObjectId(cursor)) {
      filter._id = { $lt: new mongoose.Types.ObjectId(cursor) };
    }

    const rows = await CoursePurchase.find(filter)
      .sort({ _id: -1 })
      .limit(limit + 1)
      .populate({ path: "user", select: "phoneE164 childName" })
      .populate({ path: "course", select: "title slug" })
      .lean();

    const slice = rows.slice(0, limit);
    const nextCursor = rows.length > limit ? String(rows[limit]!._id) : null;

    res.json({
      items: slice.map((p) => ({
        id: p._id.toString(),
        createdAt: p.createdAt,
        amountPaise: p.amountPaise,
        amountRupees: p.amountPaise / 100,
        couponCode: p.couponCode,
        userId: String(p.user),
        userPhone: (p.user as { phoneE164?: string } | null)?.phoneE164 ?? "",
        courseTitle: (p.course as { title?: string } | null)?.title ?? "",
      })),
      nextCursor,
    });
  }),
);

adminDashboardRouter.get(
  "/audit-logs",
  requirePermission(ADMIN_PERMISSIONS.AUDIT_READ),
  handle(async (req, res) => {
    const p = parsePage(req.query, {
      entityType: z.string().trim().max(80).optional(),
      action: z.string().trim().max(120).optional(),
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    });
    const filter: Record<string, unknown> = {};
    if (p.entityType) filter.entityType = p.entityType;
    if (p.action) filter.action = new RegExp(`^${escapeRegex(p.action)}`);
    if (p.from || p.to) {
      filter.createdAt = {
        ...(p.from ? { $gte: zonedDayStartUtc(p.from, env.scheduleTz) } : {}),
        ...(p.to ? { $lt: zonedDayEndExclusiveUtc(p.to, env.scheduleTz) } : {}),
      };
    }
    if (p.q) {
      const rx = containsRx(p.q)!;
      const admins = await Admin.find({ email: rx }).select("_id").lean();
      filter.$or = [{ action: rx }, { summary: rx }, { entityId: rx }, { actorAdminId: { $in: admins.map((a) => a._id) } }];
    }
    const [total, rows] = await Promise.all([
      AdminAuditLog.countDocuments(filter),
      AdminAuditLog.find(filter)
        .sort({ _id: -1 })
        .skip(skipOf(p))
        .limit(p.limit)
        .populate<{ actorAdminId: { email?: string } | null }>({ path: "actorAdminId", select: "email" })
        .lean(),
    ]);
    const entityTypes = await AdminAuditLog.distinct("entityType");
    res.json({
      ...paged(
        rows.map((r) => ({
          id: r._id.toString(),
          createdAt: r.createdAt,
          action: r.action,
          entityType: r.entityType,
          entityId: r.entityId,
          summary: r.summary,
          ip: r.ip,
          actorEmail: r.actorAdminId?.email ?? "",
        })),
        total,
        p,
      ),
      entityTypes: entityTypes.sort(),
    });
  }),
);

/** Everything the team needs at a glance: classes today, leads to call, money in, new families. */
adminDashboardRouter.get(
  "/metrics/overview",
  requirePermission(ADMIN_PERMISSIONS.METRICS_READ),
  handle(async (_req, res) => {
    const tz = env.scheduleTz;
    const today = todayYmd(tz);
    const dayStart = zonedDayStartUtc(today, tz);
    const dayEnd = zonedDayEndExclusiveUtc(today, tz);
    const daysAgo = (n: number) => new Date(dayStart.getTime() - (n - 1) * 864e5);
    const paidSince = async (since: Date) => {
      const [course, demo] = await Promise.all([
        CoursePurchase.aggregate<{ n: number; paise: number }>([
          { $match: { status: "paid", createdAt: { $gte: since } } },
          { $group: { _id: null, n: { $sum: 1 }, paise: { $sum: "$amountPaise" } } },
        ]),
        BookDemoEnrollment.aggregate<{ n: number; paise: number }>([
          { $match: { status: "paid", createdAt: { $gte: since } } },
          { $group: { _id: null, n: { $sum: 1 }, paise: { $sum: "$amountPaise" } } },
        ]),
      ]);
      return {
        programSales: course[0]?.n ?? 0,
        demoBookings: demo[0]?.n ?? 0,
        revenueRupees: ((course[0]?.paise ?? 0) + (demo[0]?.paise ?? 0)) / 100,
      };
    };

    const sessions = await ClassSession.find({ startsAt: { $gte: dayStart, $lt: dayEnd } })
      .populate<{ batch: BatchInfo }>(withBatchCourse)
      .sort({ startsAt: 1 })
      .limit(100)
      .lean();
    const lives = await LiveClass.find({ session: { $in: sessions.map((s) => s._id) } }).lean();
    const liveBy = new Map(lives.map((l) => [String(l.session), l]));
    // A class started early or running late may sit outside today; count every class live right now.
    const liveNow = await LiveClass.find({ status: "live" })
      .populate<{ session: { startsAt: Date; durationMinutes: number } | null }>("session", "startsAt durationMinutes")
      .lean();

    const [paid7, paid30, paidToday, students, newStudentsToday, newStudents7, activeEnrollments, leads, recentLeads] =
      await Promise.all([
        paidSince(daysAgo(7)),
        paidSince(daysAgo(30)),
        paidSince(dayStart),
        User.countDocuments({}),
        User.countDocuments({ createdAt: { $gte: dayStart } }),
        User.countDocuments({ createdAt: { $gte: daysAgo(7) } }),
        Enrollment.countDocuments({ status: "active" }),
        leadSummary(),
        BookDemoEnrollment.find({})
          .sort({ createdAt: -1 })
          .limit(6)
          .populate<{ course: { title: string; marketingTitle?: string } | null }>("course", "title marketingTitle")
          .lean(),
      ]);
    const names = new Map(
      (await User.find({ phoneE164: { $in: recentLeads.map((l) => l.phoneE164) } }).select("phoneE164 childName").lean()).map((u) => [
        u.phoneE164,
        u.childName ?? "",
      ]),
    );

    res.json({
      today,
      liveNow: liveNow.filter((l) => l.session && phaseOf(l.session, l) === "live").length,
      classesToday: sessions.map((s) => {
        const live = liveBy.get(s._id.toString());
        return {
          id: s._id.toString(),
          title: s.title,
          subject: s.subject,
          teacherName: s.teacherName ?? "",
          hasTeacher: Boolean(s.teacher),
          startsAt: s.startsAt.toISOString(),
          durationMinutes: s.durationMinutes,
          batch: batchLabel(s.batch),
          phase: phaseOf(s, live),
        };
      }),
      leads,
      sales: { today: paidToday, last7: paid7, last30: paid30 },
      students: { total: students, newToday: newStudentsToday, new7: newStudents7, activeEnrollments },
      recentLeads: recentLeads.map((l) => ({
        id: l._id.toString(),
        kind: "book_demo",
        phone: l.phoneE164,
        childName: names.get(l.phoneE164) ?? "",
        course: l.course?.marketingTitle || l.course?.title || "Deleted course",
        grade: l.grade,
        payStatus: l.status,
        amountRupees: l.amountPaise / 100,
        createdAt: l.createdAt.toISOString(),
      })),
    });
  }),
);
