import { Router } from "express";
import mongoose from "mongoose";
import { z } from "zod";
import { env } from "../../env.js";
import { zonedDayStartUtc } from "../../util/scheduleTime.js";
import { ADMIN_PERMISSIONS } from "../../constants/adminPermissions.js";
import { requireAdminAuth, requirePermission } from "../../middleware/adminAuth.js";
import { Test } from "../../models/Test.js";
import { writeAdminAudit } from "../../services/auditService.js";
import { asyncHandler } from "../../util/asyncHandler.js";
import { handle } from "../../live/http.js";
import { TestAttempt } from "../../models/TestAttempt.js";
import { boolFlag, containsRx, paged, parsePage, skipOf } from "../../util/paging.js";
import { todayYmd } from "../../util/scheduleTime.js";

export const adminTestsRouter = Router();

adminTestsRouter.use(requireAdminAuth);

const ymdZ = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

adminTestsRouter.get(
  "/",
  requirePermission(ADMIN_PERMISSIONS.COURSES_READ),
  handle(async (req, res) => {
    const p = parsePage(req.query, {
      kind: z.enum(["test", "daily"]).optional(),
      active: boolFlag,
      courseId: z.string().regex(/^[a-f\d]{24}$/i).optional(),
      /** Daily challenges: from today on, or before today. */
      when: z.enum(["upcoming", "past", "all"]).default("all"),
      dailyFrom: ymdZ.optional(),
      dailyTo: ymdZ.optional(),
    });
    const filter: Record<string, unknown> = {};
    if (p.kind === "daily") filter.kind = "daily";
    if (p.kind === "test") filter.kind = { $ne: "daily" };
    if (p.active !== undefined) filter.isActive = p.active;
    if (p.courseId) filter.courseIds = new mongoose.Types.ObjectId(p.courseId);
    const today = todayYmd(env.scheduleTz);
    const day: Record<string, string> = {};
    if (p.when === "upcoming") day.$gte = today;
    if (p.when === "past") day.$lt = today;
    if (p.dailyFrom) day.$gte = p.dailyFrom > (day.$gte ?? "") ? p.dailyFrom : day.$gte!;
    if (p.dailyTo) day.$lte = p.dailyTo;
    if (Object.keys(day).length) filter.dailyOn = day;
    const rx = containsRx(p.q);
    if (rx) filter.$or = [{ title: rx }, { slug: rx }, { subject: rx }];
    const sort: Record<string, 1 | -1> =
      p.kind === "daily" ? (p.when === "upcoming" ? { dailyOn: 1, _id: 1 } : { dailyOn: -1, _id: 1 }) : { updatedAt: -1 };
    const [total, rows] = await Promise.all([
      Test.countDocuments(filter),
      Test.find(filter).select("-questions.explanation").sort(sort).skip(skipOf(p)).limit(p.limit).lean(),
    ]);
    const attempts = await TestAttempt.aggregate<{ _id: unknown; n: number; avg: number | null }>([
      { $match: { test: { $in: rows.map((t) => t._id) }, status: "submitted" } },
      { $group: { _id: "$test", n: { $sum: 1 }, avg: { $avg: "$result.accuracyPct" } } },
    ]);
    const attemptsBy = new Map(attempts.map((a) => [String(a._id), a]));
    res.json(
      paged(
        rows.map((t) => ({
          id: t._id.toString(),
          slug: t.slug,
          title: t.title,
          isActive: t.isActive !== false,
          recommended: Boolean(t.recommended),
          kind: t.kind ?? "test",
          subject: t.subject ?? "",
          grades: t.grades ?? [],
          dailyOn: t.dailyOn ?? null,
          durationMins: t.durationMins,
          totalMarks: t.totalMarks,
          questionCount: t.questions?.length ?? 0,
          courseIds: (t.courseIds ?? []).map(String),
          submissions: attemptsBy.get(t._id.toString())?.n ?? 0,
          avgAccuracyPct:
            attemptsBy.get(t._id.toString())?.avg != null ? Math.round(attemptsBy.get(t._id.toString())!.avg!) : null,
          updatedAt: t.updatedAt,
        })),
        total,
        p,
      ),
    );
  }),
);

const optionZ = z.object({
  id: z.string().min(1).max(64),
  text: z.string().min(1).max(2000),
});

const questionZ = z.object({
  publicId: z.string().min(1).max(120),
  sectionId: z.string().min(1).max(120),
  type: z.literal("single"),
  text: z.string().min(1).max(4000),
  options: z.array(optionZ).min(2),
  correctOptionId: z.string().min(1).max(64),
  marks: z.number().min(0),
  negativeMarks: z.number().min(0).optional(),
  explanation: z.string().max(8000).optional(),
});

const sectionZ = z.object({
  id: z.string().min(1).max(120),
  title: z.string().min(1).max(200),
  order: z.number().optional(),
});

/** A daily challenge opens at the start of its day, which the existing start-time checks enforce. */
function kindFields(b: { kind: "test" | "daily"; subject: string; grades: number[]; dailyOn?: string | null; startAt?: string | null }) {
  const daily = b.kind === "daily" && b.dailyOn ? b.dailyOn : null;
  return {
    kind: b.kind,
    subject: b.subject,
    grades: b.grades,
    dailyOn: daily,
    startAt: daily ? zonedDayStartUtc(daily, env.scheduleTz) : b.startAt ? new Date(b.startAt) : null,
  };
}

const testUpsertBody = z.object({
  slug: z.string().min(1).max(160),
  title: z.string().min(1).max(200),
  courseIds: z.array(z.string()).optional().default([]),
  isActive: z.boolean().optional(),
  recommended: z.boolean().optional(),
  kind: z.enum(["test", "daily"]).optional().default("test"),
  subject: z.string().trim().max(80).optional().default(""),
  grades: z.array(z.number().int().min(1).max(12)).max(12).optional().default([]),
  dailyOn: z.union([z.string().regex(/^\d{4}-\d{2}-\d{2}$/), z.null()]).optional(),
  startAt: z.union([z.string(), z.null()]).optional(),
  durationMins: z.number().min(1).max(600),
  totalMarks: z.number().min(1),
  attemptsCount: z.number().min(0).optional(),
  generalInstructions: z.string().max(12000).optional(),
  testInstructions: z.string().max(12000).optional(),
  sections: z.array(sectionZ).optional().default([]),
  questions: z.array(questionZ).min(1),
});

adminTestsRouter.post(
  "/",
  requirePermission(ADMIN_PERMISSIONS.TESTS_WRITE),
  asyncHandler(async (req, res) => {
    const parsed = testUpsertBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten().fieldErrors });
      return;
    }
    const b = parsed.data;
    const courseIds = b.courseIds.filter((id) => mongoose.isValidObjectId(id)).map((id) => new mongoose.Types.ObjectId(id));
    try {
      const doc = await Test.create({
        slug: b.slug.trim(),
        title: b.title,
        courseIds,
        isActive: b.isActive !== false,
        recommended: Boolean(b.recommended),
        ...kindFields(b),
        durationMins: b.durationMins,
        totalMarks: b.totalMarks,
        attemptsCount: b.attemptsCount ?? 0,
        generalInstructions: b.generalInstructions ?? "",
        testInstructions: b.testInstructions ?? "",
        sections: b.sections.map((s) => ({
          id: s.id,
          title: s.title,
          order: s.order ?? 0,
        })),
        questions: b.questions.map((q) => ({
          publicId: q.publicId,
          sectionId: q.sectionId,
          type: "single" as const,
          text: q.text,
          options: q.options,
          correctOptionId: q.correctOptionId,
          marks: q.marks,
          negativeMarks: q.negativeMarks ?? 0,
          explanation: q.explanation ?? "",
        })),
      });
      await writeAdminAudit({
        actorAdminId: req.admin!.id,
        action: "test.create",
        entityType: "Test",
        entityId: doc._id.toString(),
        summary: doc.slug,
        ip: req.ip,
      });
      res.status(201).json({ id: doc._id.toString() });
    } catch (e: unknown) {
      if (e && typeof e === "object" && "code" in e && (e as { code?: number }).code === 11000) {
        res.status(409).json({ error: "Slug already exists" });
        return;
      }
      throw e;
    }
  }),
);

adminTestsRouter.get(
  "/:testId",
  requirePermission(ADMIN_PERMISSIONS.COURSES_READ),
  asyncHandler(async (req, res) => {
    const { testId } = req.params;
    if (!mongoose.isValidObjectId(testId)) {
      res.status(400).json({ error: "Invalid test id" });
      return;
    }
    const t = await Test.findById(testId).lean();
    if (!t) {
      res.status(404).json({ error: "Test not found" });
      return;
    }
    res.json({ test: t });
  }),
);

adminTestsRouter.put(
  "/:testId",
  requirePermission(ADMIN_PERMISSIONS.TESTS_WRITE),
  asyncHandler(async (req, res) => {
    const { testId } = req.params;
    if (!mongoose.isValidObjectId(testId)) {
      res.status(400).json({ error: "Invalid test id" });
      return;
    }
    const parsed = testUpsertBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten().fieldErrors });
      return;
    }
    const b = parsed.data;
    const courseIds = b.courseIds.filter((id) => mongoose.isValidObjectId(id)).map((id) => new mongoose.Types.ObjectId(id));

    try {
      const updated = await Test.findOneAndUpdate(
        { _id: testId },
        {
          $set: {
            slug: b.slug.trim(),
            title: b.title,
            courseIds,
            isActive: b.isActive !== false,
            recommended: Boolean(b.recommended),
            ...kindFields(b),
            durationMins: b.durationMins,
            totalMarks: b.totalMarks,
            attemptsCount: b.attemptsCount ?? 0,
            generalInstructions: b.generalInstructions ?? "",
            testInstructions: b.testInstructions ?? "",
            sections: b.sections.map((s) => ({
              id: s.id,
              title: s.title,
              order: s.order ?? 0,
            })),
            questions: b.questions.map((q) => ({
              publicId: q.publicId,
              sectionId: q.sectionId,
              type: "single" as const,
              text: q.text,
              options: q.options,
              correctOptionId: q.correctOptionId,
              marks: q.marks,
              negativeMarks: q.negativeMarks ?? 0,
              explanation: q.explanation ?? "",
            })),
          },
        },
        { new: true },
      ).lean();

      if (!updated) {
        res.status(404).json({ error: "Test not found" });
        return;
      }

      await writeAdminAudit({
        actorAdminId: req.admin!.id,
        action: "test.replace",
        entityType: "Test",
        entityId: testId,
        summary: b.slug,
        ip: req.ip,
      });
      res.json({ ok: true });
    } catch (e: unknown) {
      if (e && typeof e === "object" && "code" in e && (e as { code?: number }).code === 11000) {
        res.status(409).json({ error: "Slug already exists" });
        return;
      }
      throw e;
    }
  }),
);

adminTestsRouter.delete(
  "/:testId",
  requirePermission(ADMIN_PERMISSIONS.TESTS_WRITE),
  asyncHandler(async (req, res) => {
    const { testId } = req.params;
    if (!mongoose.isValidObjectId(testId)) {
      res.status(400).json({ error: "Invalid test id" });
      return;
    }
    await Test.findByIdAndDelete(testId);
    await writeAdminAudit({
      actorAdminId: req.admin!.id,
      action: "test.delete",
      entityType: "Test",
      entityId: testId,
      ip: req.ip,
    });
    res.json({ ok: true });
  }),
);
