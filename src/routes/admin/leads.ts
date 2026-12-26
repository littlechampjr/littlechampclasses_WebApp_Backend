import ExcelJS from "exceljs";
import { Router, type Request } from "express";
import mongoose from "mongoose";
import { z } from "zod";
import { ADMIN_PERMISSIONS } from "../../constants/adminPermissions.js";
import { env } from "../../env.js";
import { handle } from "../../live/http.js";
import { HttpError } from "../../live/service.js";
import { requireAdminAuth, requirePermission } from "../../middleware/adminAuth.js";
import { BookDemoEnrollment } from "../../models/BookDemoEnrollment.js";
import { Course } from "../../models/Course.js";
import { CourseBatch } from "../../models/CourseBatch.js";
import { Enrollment } from "../../models/Enrollment.js";
import { InterestedUser } from "../../models/InterestedUser.js";
import { CALL_STATUSES, LEAD_KINDS, LeadActivity, LeadState, type LeadKind } from "../../models/LeadCrm.js";
import { User } from "../../models/User.js";
import { containsRx, paged, parsePage, phoneDigits, skipOf } from "../../util/paging.js";
import { todayYmd, zonedDayEndExclusiveUtc, zonedDayStartUtc } from "../../util/scheduleTime.js";
import { audit, courseName, iso, oid, rupees, type CourseInfo } from "./shared.js";

/**
 * Leads for the sales team: every demo booking (paid or dropped off) and every "I'm interested" sign-up,
 * with the call outcome, notes and next follow-up kept alongside.
 */
export const adminLeadsRouter = Router();
adminLeadsRouter.use(requireAdminAuth);

const canRead = requirePermission(ADMIN_PERMISSIONS.LEADS_READ);
const canWrite = requirePermission(ADMIN_PERMISSIONS.LEADS_WRITE);

const PAY_STATUSES = ["draft", "otp_verified", "payment_pending", "paid", "failed", "cancelled", "interested"] as const;

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const leadFilters = {
  source: z.enum(LEAD_KINDS).optional(),
  status: z.enum(PAY_STATUSES).optional(),
  callStatus: z.enum(CALL_STATUSES).optional(),
  courseId: z.string().regex(/^[a-f\d]{24}$/i).optional(),
  from: ymd.optional(),
  to: ymd.optional(),
  /** today: follow-up due today or earlier; overdue: before today; upcoming: after today; none: no follow-up set. */
  due: z.enum(["today", "overdue", "upcoming", "none"]).optional(),
  sort: z.enum(["newest", "oldest", "followup"]).default("newest"),
};

type LeadRow = {
  _id: mongoose.Types.ObjectId;
  kind: LeadKind;
  phoneE164: string;
  course: mongoose.Types.ObjectId;
  batch: mongoose.Types.ObjectId | null;
  grade: number | null;
  payStatus: string;
  amountPaise: number;
  razorpayOrderId: string;
  razorpayPaymentId: string;
  createdAt: Date;
  callStatus: string;
  nextFollowUpAt: Date | null;
  lastContactedAt: Date | null;
  lastNote: string;
  attempts: number;
};

/** Both lead sources in one shape, with their call state joined on. */
function leadsPipeline(): mongoose.PipelineStage[] {
  const interestPhone = {
    $cond: [{ $eq: [{ $strLenCP: "$phone" }, 10] }, { $concat: ["+91", "$phone"] }, "$phone"],
  };
  return [
    {
      $project: {
        kind: { $literal: "book_demo" },
        phoneE164: 1,
        course: 1,
        batch: 1,
        grade: 1,
        payStatus: "$status",
        amountPaise: 1,
        razorpayOrderId: 1,
        razorpayPaymentId: 1,
        createdAt: 1,
      },
    },
    {
      $unionWith: {
        coll: InterestedUser.collection.name,
        pipeline: [
          {
            $project: {
              kind: { $literal: "interest" },
              phoneE164: interestPhone,
              course: 1,
              batch: { $literal: null },
              grade: { $literal: null },
              payStatus: { $literal: "interested" },
              amountPaise: { $literal: 0 },
              razorpayOrderId: { $literal: "" },
              razorpayPaymentId: { $literal: "" },
              createdAt: 1,
            },
          },
        ],
      },
    },
    {
      $lookup: {
        from: LeadState.collection.name,
        let: { k: "$kind", r: "$_id" },
        pipeline: [{ $match: { $expr: { $and: [{ $eq: ["$kind", "$$k"] }, { $eq: ["$ref", "$$r"] }] } } }],
        as: "state",
      },
    },
    { $set: { state: { $arrayElemAt: ["$state", 0] } } },
    {
      $set: {
        callStatus: { $ifNull: ["$state.callStatus", "new"] },
        nextFollowUpAt: { $ifNull: ["$state.nextFollowUpAt", null] },
        lastContactedAt: { $ifNull: ["$state.lastContactedAt", null] },
        lastNote: { $ifNull: ["$state.lastNote", ""] },
        attempts: { $ifNull: ["$state.attempts", 0] },
      },
    },
    { $unset: "state" },
  ];
}

const tz = () => env.scheduleTz;
const todayStart = () => zonedDayStartUtc(todayYmd(tz()), tz());
const todayEnd = () => zonedDayEndExclusiveUtc(todayYmd(tz()), tz());

async function buildMatch(p: ReturnType<typeof parseLeadQuery>) {
  const and: Record<string, unknown>[] = [];
  if (p.source) and.push({ kind: p.source });
  if (p.status) and.push({ payStatus: p.status });
  if (p.callStatus) and.push({ callStatus: p.callStatus });
  if (p.courseId) and.push({ course: oid(p.courseId) });
  if (p.from) and.push({ createdAt: { $gte: zonedDayStartUtc(p.from, tz()) } });
  if (p.to) and.push({ createdAt: { $lt: zonedDayEndExclusiveUtc(p.to, tz()) } });
  if (p.due === "today") and.push({ nextFollowUpAt: { $ne: null, $lt: todayEnd() } });
  if (p.due === "overdue") and.push({ nextFollowUpAt: { $ne: null, $lt: todayStart() } });
  if (p.due === "upcoming") and.push({ nextFollowUpAt: { $gte: todayEnd() } });
  if (p.due === "none") and.push({ nextFollowUpAt: null });
  if (p.q) {
    const digits = phoneDigits(p.q);
    const rx = containsRx(p.q)!;
    // A child's name lives on the account, so look the matching numbers up first.
    const named = await User.find({ childName: rx }).select("phoneE164").limit(500).lean();
    and.push({
      $or: [
        ...(digits ? [{ phoneE164: new RegExp(digits) }] : []),
        ...(named.length ? [{ phoneE164: { $in: named.map((u) => u.phoneE164) } }] : []),
        { razorpayPaymentId: rx },
        { razorpayOrderId: rx },
      ],
    });
  }
  return and.length ? { $and: and } : {};
}

const parseLeadQuery = (query: unknown) => parsePage(query, leadFilters);

const sortOf = (s: "newest" | "oldest" | "followup"): Record<string, 1 | -1> =>
  s === "oldest" ? { createdAt: 1, _id: 1 } : s === "followup" ? { hasFollowUp: -1, nextFollowUpAt: 1, createdAt: -1 } : { createdAt: -1, _id: -1 };

/** Names, courses and batches for a page of leads. */
async function decorate(rows: LeadRow[]) {
  const phones = [...new Set(rows.map((r) => r.phoneE164))];
  const [users, courses, batches] = await Promise.all([
    User.find({ phoneE164: { $in: phones } }).select("phoneE164 childName childGrade").lean(),
    Course.find({ _id: { $in: rows.map((r) => r.course) } }).select("title marketingTitle pricePaise").lean(),
    CourseBatch.find({ _id: { $in: rows.map((r) => r.batch).filter(Boolean) } }).select("code").lean(),
  ]);
  const userBy = new Map(users.map((u) => [u.phoneE164, u]));
  const customers = new Set(
    (await Enrollment.distinct("user", { user: { $in: users.map((u) => u._id) }, status: "active", source: "program" })).map(String),
  );
  const courseBy = new Map(courses.map((c) => [String(c._id), c]));
  const batchBy = new Map(batches.map((b) => [String(b._id), b]));
  return rows.map((r) => {
    const u = userBy.get(r.phoneE164);
    return {
      id: r._id.toString(),
      kind: r.kind,
      phone: r.phoneE164,
      childName: u?.childName ?? "",
      grade: r.grade ?? u?.childGrade ?? null,
      userId: u ? u._id.toString() : null,
      isCustomer: u ? customers.has(u._id.toString()) : false,
      courseId: String(r.course),
      course: courseName((courseBy.get(String(r.course)) as CourseInfo) ?? null),
      batchCode: r.batch ? (batchBy.get(String(r.batch))?.code ?? "") : "",
      payStatus: r.payStatus,
      amountRupees: rupees(r.amountPaise),
      razorpayOrderId: r.razorpayOrderId ?? "",
      razorpayPaymentId: r.razorpayPaymentId ?? "",
      createdAt: r.createdAt.toISOString(),
      callStatus: r.callStatus,
      nextFollowUpAt: iso(r.nextFollowUpAt),
      lastContactedAt: iso(r.lastContactedAt),
      lastNote: r.lastNote ?? "",
      attempts: r.attempts ?? 0,
    };
  });
}

async function runList(query: unknown, forExport = false) {
  const p = parseLeadQuery(query);
  const match = await buildMatch(p);
  const page = forExport ? [{ $limit: 5000 }] : [{ $skip: skipOf(p) }, { $limit: p.limit }];
  const [out] = await BookDemoEnrollment.aggregate<{ items: LeadRow[]; total: { n: number }[] }>([
    ...leadsPipeline(),
    { $match: match },
    { $set: { hasFollowUp: { $cond: [{ $eq: ["$nextFollowUpAt", null] }, 0, 1] } } },
    { $sort: sortOf(p.sort) },
    { $facet: { items: page, total: [{ $count: "n" }] } },
  ]);
  return { p, rows: out?.items ?? [], total: out?.total[0]?.n ?? 0 };
}

adminLeadsRouter.get(
  "/",
  canRead,
  handle(async (req, res) => {
    const { p, rows, total } = await runList(req.query);
    res.json(paged(await decorate(rows), total, p));
  }),
);

/** Counts for the pipeline tabs and the dashboard. */
adminLeadsRouter.get(
  "/summary",
  canRead,
  handle(async (_req, res) => {
    res.json(await leadSummary());
  }),
);

export async function leadSummary() {
  const start = todayStart();
  const end = todayEnd();
  const [out] = await BookDemoEnrollment.aggregate<{
    byStatus: { _id: string; n: number }[];
    newToday: { n: number }[];
    dueToday: { n: number }[];
    overdue: { n: number }[];
    total: { n: number }[];
    paidToday: { n: number }[];
  }>([
    ...leadsPipeline(),
    {
      $facet: {
        byStatus: [{ $group: { _id: "$callStatus", n: { $sum: 1 } } }],
        newToday: [{ $match: { createdAt: { $gte: start, $lt: end } } }, { $count: "n" }],
        dueToday: [{ $match: { nextFollowUpAt: { $ne: null, $lt: end } } }, { $count: "n" }],
        overdue: [{ $match: { nextFollowUpAt: { $ne: null, $lt: start } } }, { $count: "n" }],
        total: [{ $count: "n" }],
        paidToday: [{ $match: { payStatus: "paid", createdAt: { $gte: start, $lt: end } } }, { $count: "n" }],
      },
    },
  ]);
  const n = (a?: { n: number }[]) => a?.[0]?.n ?? 0;
  return {
    total: n(out?.total),
    newToday: n(out?.newToday),
    dueToday: n(out?.dueToday),
    overdue: n(out?.overdue),
    paidToday: n(out?.paidToday),
    byCallStatus: Object.fromEntries(CALL_STATUSES.map((s) => [s, out?.byStatus.find((b) => b._id === s)?.n ?? 0])),
  };
}

adminLeadsRouter.get(
  "/export",
  canRead,
  handle(async (req, res) => {
    const { rows } = await runList(req.query, true);
    const items = await decorate(rows);
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Leads");
    ws.columns = [
      { header: "Created", key: "createdAt", width: 20 },
      { header: "Source", key: "kind", width: 12 },
      { header: "Phone", key: "phone", width: 16 },
      { header: "Child", key: "childName", width: 20 },
      { header: "Class", key: "grade", width: 8 },
      { header: "Course", key: "course", width: 32 },
      { header: "Batch", key: "batchCode", width: 10 },
      { header: "Payment", key: "payStatus", width: 16 },
      { header: "Amount (₹)", key: "amountRupees", width: 12 },
      { header: "Call status", key: "callStatus", width: 16 },
      { header: "Next follow-up", key: "nextFollowUpAt", width: 20 },
      { header: "Last note", key: "lastNote", width: 50 },
    ];
    ws.getRow(1).font = { bold: true };
    for (const r of items) ws.addRow(r);
    await audit(req, "lead.export", "Lead", "", `${items.length} rows`);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="leads-${todayYmd(tz())}.xlsx"`);
    await wb.xlsx.write(res);
    res.end();
  }),
);

async function loadLead(req: Request) {
  const kind = z.enum(LEAD_KINDS).safeParse(req.params.kind);
  if (!kind.success || !mongoose.isValidObjectId(req.params.id)) throw new HttpError(400, "Invalid lead");
  const id = oid(req.params.id);
  const [out] = await BookDemoEnrollment.aggregate<LeadRow>([
    ...leadsPipeline(),
    { $match: { kind: kind.data, _id: id } },
    { $limit: 1 },
  ]);
  if (!out) throw new HttpError(404, "Lead not found");
  return out;
}

adminLeadsRouter.get(
  "/:kind/:id",
  canRead,
  handle(async (req, res) => {
    const lead = await loadLead(req);
    const [[item], history, others] = await Promise.all([
      decorate([lead]),
      LeadActivity.find({ kind: lead.kind, ref: lead._id }).sort({ createdAt: -1 }).limit(200).lean(),
      BookDemoEnrollment.aggregate<LeadRow>([
        ...leadsPipeline(),
        { $match: { phoneE164: lead.phoneE164, _id: { $ne: lead._id } } },
        { $sort: { createdAt: -1 } },
        { $limit: 20 },
      ]),
    ]);
    const user = item?.userId ? await User.findById(item.userId).lean() : null;
    const programs = user
      ? await Enrollment.find({ user: user._id, status: "active" })
          .populate<{ batch: { code: string; course: CourseInfo } | null }>({
            path: "batch",
            select: "code course",
            populate: { path: "course", select: "title marketingTitle" },
          })
          .lean()
      : [];
    res.json({
      lead: item,
      history: history.map((h) => ({
        id: h._id.toString(),
        at: h.createdAt.toISOString(),
        adminEmail: h.adminEmail,
        previousStatus: h.previousStatus,
        callStatus: h.callStatus,
        note: h.note,
        nextFollowUpAt: iso(h.nextFollowUpAt),
      })),
      otherLeads: await decorate(others),
      programs: programs.map((e) => `${courseName(e.batch?.course ?? null)} · ${e.batch?.code ?? ""}`),
    });
  }),
);

const activityBody = z
  .object({
    callStatus: z.enum(CALL_STATUSES).optional(),
    note: z.string().trim().max(2000).optional(),
    nextFollowUpAt: z.union([z.string().datetime({ offset: true }), z.null()]).optional(),
  })
  .refine((b) => b.callStatus || b.note || b.nextFollowUpAt !== undefined, "Choose a call result, add a note or set a follow-up");

/** Log a call: outcome, note and next follow-up in one go. Kept as history and in the audit log. */
adminLeadsRouter.post(
  "/:kind/:id/activity",
  canWrite,
  handle(async (req, res) => {
    const lead = await loadLead(req);
    const parsed = activityBody.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? "Check the form");
    const b = parsed.data;
    const now = new Date();
    const followUp = b.nextFollowUpAt === undefined ? undefined : b.nextFollowUpAt ? new Date(b.nextFollowUpAt) : null;
    const set: Record<string, unknown> = { phoneE164: lead.phoneE164, updatedBy: oid(req.admin!.id) };
    if (b.callStatus) {
      set.callStatus = b.callStatus;
      set.lastContactedAt = now;
    }
    if (b.note) set.lastNote = b.note;
    if (followUp !== undefined) set.nextFollowUpAt = followUp;
    // Closed leads need no reminder.
    if (b.callStatus === "converted" || b.callStatus === "not_interested") set.nextFollowUpAt = null;
    await LeadState.updateOne(
      { kind: lead.kind, ref: lead._id },
      { $set: set, ...(b.callStatus ? { $inc: { attempts: 1 } } : {}) },
      { upsert: true },
    );
    await LeadActivity.create({
      kind: lead.kind,
      ref: lead._id,
      phoneE164: lead.phoneE164,
      admin: oid(req.admin!.id),
      adminEmail: req.admin!.email,
      previousStatus: lead.callStatus,
      callStatus: b.callStatus ?? null,
      note: b.note ?? "",
      nextFollowUpAt: (set.nextFollowUpAt as Date | null | undefined) ?? null,
    });
    await audit(req, "lead.update", lead.kind === "book_demo" ? "BookDemoEnrollment" : "InterestedUser", lead._id.toString(), b.callStatus ?? "note");
    res.json({ ok: true });
  }),
);
