import { randomUUID } from "node:crypto";
import { Router } from "express";
import mongoose from "mongoose";
import { z } from "zod";
import { handle } from "../live/http.js";
import { HttpError } from "../live/service.js";
import { Course } from "../models/Course.js";
import { Test } from "../models/Test.js";
import { TestAttempt } from "../models/TestAttempt.js";
import { containsRx, paged, parsePage, skipOf } from "../util/paging.js";
import { isId, requireScope, type Scope } from "./scope.js";

/**
 * Quizzes a teacher writes for their course. They are ordinary `Test` documents scoped by
 * `courseIds`, so learners find them in the program's Homework exactly like the admin's tests.
 */
export const teachTestsRouter = Router();

const OPTION_IDS = ["a", "b", "c", "d"] as const;

const questionSchema = z.object({
  text: z.string().trim().min(1).max(4000),
  options: z.array(z.string().trim().min(1).max(2000)).length(4),
  correctIndex: z.number().int().min(0).max(3),
  marks: z.number().int().min(1).max(20).default(1),
  explanation: z.string().trim().max(8000).default(""),
});

const testSchema = z.object({
  courseId: z.string().regex(/^[a-f\d]{24}$/i),
  title: z.string().trim().min(1).max(200),
  subject: z.string().trim().max(80).default(""),
  durationMins: z.number().int().min(1).max(180),
  instructions: z.string().trim().max(4000).default(""),
  questions: z.array(questionSchema).min(1).max(50),
  published: z.boolean().default(false),
});

function toDoc(b: z.infer<typeof testSchema>) {
  return {
    title: b.title,
    subject: b.subject,
    durationMins: b.durationMins,
    generalInstructions: b.instructions,
    totalMarks: b.questions.reduce((n, q) => n + q.marks, 0),
    sections: [{ id: "main", title: b.subject || "Questions", order: 0 }],
    questions: b.questions.map((q, i) => ({
      publicId: `q${i + 1}`,
      sectionId: "main",
      type: "single" as const,
      text: q.text,
      options: q.options.map((text, j) => ({ id: OPTION_IDS[j]!, text })),
      correctOptionId: OPTION_IDS[q.correctIndex]!,
      marks: q.marks,
      negativeMarks: 0,
      explanation: q.explanation,
    })),
  };
}

type TestLean = {
  _id: mongoose.Types.ObjectId;
  courseIds?: unknown[];
  title: string;
  subject?: string;
  isActive?: boolean;
  durationMins: number;
  totalMarks: number;
  questions: { text: string; options: { id: string; text: string }[]; correctOptionId: string; marks: number; explanation?: string }[];
  generalInstructions?: string;
  updatedAt?: Date;
  createdAt?: Date;
};

async function listDtos(rows: TestLean[]) {
  const ids = rows.map((r) => r._id);
  const [stats, courses] = await Promise.all([
    TestAttempt.aggregate<{ _id: mongoose.Types.ObjectId; n: number; avg: number | null }>([
      { $match: { test: { $in: ids }, status: "submitted" } },
      { $group: { _id: "$test", n: { $sum: 1 }, avg: { $avg: "$result.totalScore" } } },
    ]),
    Course.find({ _id: { $in: rows.flatMap((r) => r.courseIds ?? []) } })
      .select("title marketingTitle")
      .lean(),
  ]);
  const by = new Map(stats.map((s) => [String(s._id), s]));
  const titles = new Map(courses.map((c) => [String(c._id), c.marketingTitle || c.title]));
  return rows.map((t) => {
    const courseId = t.courseIds?.[0] ? String(t.courseIds[0]) : "";
    const s = by.get(String(t._id));
    return {
      id: String(t._id),
      courseId,
      courseTitle: titles.get(courseId) ?? "",
      title: t.title,
      subject: t.subject ?? "",
      published: t.isActive !== false,
      durationMins: t.durationMins,
      totalMarks: t.totalMarks,
      questionCount: t.questions.length,
      attempts: s?.n ?? 0,
      averageScore: s?.avg != null ? Math.round(s.avg * 10) / 10 : null,
      updatedAt: t.updatedAt?.toISOString() ?? null,
    };
  });
}

function fullDto(t: TestLean) {
  return {
    id: String(t._id),
    courseId: t.courseIds?.[0] ? String(t.courseIds[0]) : "",
    title: t.title,
    subject: t.subject ?? "",
    durationMins: t.durationMins,
    instructions: t.generalInstructions ?? "",
    published: t.isActive !== false,
    totalMarks: t.totalMarks,
    questions: t.questions.map((q) => ({
      text: q.text,
      options: q.options.map((o) => o.text),
      correctIndex: Math.max(0, q.options.findIndex((o) => o.id === q.correctOptionId)),
      marks: q.marks,
      explanation: q.explanation ?? "",
    })),
  };
}

teachTestsRouter.get(
  "/",
  handle(async (req, res) => {
    const scope = await requireScope(req);
    const p = parsePage(req.query, { courseId: z.string().regex(/^[a-f\d]{24}$/i).optional() });
    const where: Record<string, unknown> = { createdByTeacher: new mongoose.Types.ObjectId(scope.me.teacherId) };
    if (p.courseId) where.courseIds = new mongoose.Types.ObjectId(p.courseId);
    const rx = containsRx(p.q);
    if (rx) where.$or = [{ title: rx }, { subject: rx }];
    const [total, rows] = await Promise.all([
      Test.countDocuments(where),
      Test.find(where).sort({ updatedAt: -1 }).skip(skipOf(p)).limit(p.limit).lean(),
    ]);
    res.json(paged(await listDtos(rows as TestLean[]), total, p));
  }),
);

async function loadMine(scope: Scope, id: string | undefined) {
  if (!isId(id)) throw new HttpError(400, "Invalid test id");
  const t = await Test.findById(id).lean();
  if (!t) throw new HttpError(404, "Test not found");
  if (String(t.createdByTeacher ?? "") !== scope.me.teacherId) throw new HttpError(403, "This test belongs to another teacher");
  return t as unknown as TestLean;
}

teachTestsRouter.get(
  "/:id",
  handle(async (req, res) => {
    const scope = await requireScope(req);
    const t = await loadMine(scope, req.params.id);
    const attempts = await TestAttempt.countDocuments({ test: t._id, status: "submitted" });
    res.json({ test: { ...fullDto(t), attempts } });
  }),
);

const badTest = "A test needs a course, a title, a duration and questions with 4 options and a correct answer";

teachTestsRouter.post(
  "/",
  handle(async (req, res) => {
    const scope = await requireScope(req);
    const parsed = testSchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, badTest);
    const b = parsed.data;
    if (!scope.hasCourse(b.courseId)) throw new HttpError(403, "This course is not one of yours");
    const doc = await Test.create({
      ...toDoc(b),
      slug: `teacher-${scope.me.teacherId.slice(-6)}-${randomUUID().slice(0, 8)}`,
      courseIds: [b.courseId],
      createdByTeacher: scope.me.teacherId,
      isActive: b.published,
      kind: "test",
    });
    res.status(201).json({ id: String(doc._id) });
  }),
);

teachTestsRouter.patch(
  "/:id",
  handle(async (req, res) => {
    const scope = await requireScope(req);
    const t = await loadMine(scope, req.params.id);
    const parsed = testSchema.partial().safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, badTest);
    const b = parsed.data;
    const set: Record<string, unknown> = {};
    if (b.courseId !== undefined) {
      if (!scope.hasCourse(b.courseId)) throw new HttpError(403, "This course is not one of yours");
      set.courseIds = [b.courseId];
    }
    if (b.published !== undefined) set.isActive = b.published;
    if (b.title !== undefined) set.title = b.title;
    if (b.subject !== undefined) set.subject = b.subject;
    if (b.durationMins !== undefined) set.durationMins = b.durationMins;
    if (b.instructions !== undefined) set.generalInstructions = b.instructions;
    if (b.questions !== undefined) {
      // Changing questions under a submitted attempt would make its saved result wrong.
      if (await TestAttempt.exists({ test: t._id })) {
        throw new HttpError(409, "Students have already taken this test, so its questions can no longer change");
      }
      const d = toDoc({ ...fullDto(t), ...b, questions: b.questions } as z.infer<typeof testSchema>);
      Object.assign(set, { questions: d.questions, totalMarks: d.totalMarks, sections: d.sections });
    }
    await Test.updateOne({ _id: t._id }, { $set: set });
    res.json({ ok: true });
  }),
);
