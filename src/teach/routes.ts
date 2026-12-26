import { Router } from "express";
import mongoose from "mongoose";
import { z } from "zod";
import { env } from "../env.js";
import { handle } from "../live/http.js";
import { LiveAttendance, LiveClass, LivePoll, LivePollAnswer, type LiveClassDoc } from "../live/models.js";
import { classReport } from "../live/report.js";
import { HttpError, leaderboard, phaseOf } from "../live/service.js";
import { ClassSession, type ClassSessionDoc } from "../models/ClassSession.js";
import { Course } from "../models/Course.js";
import { CourseAssignment } from "../models/CourseAssignment.js";
import { CourseBatch } from "../models/CourseBatch.js";
import { Enrollment } from "../models/Enrollment.js";
import { Teacher } from "../models/Teacher.js";
import { Test } from "../models/Test.js";
import { TestAttempt } from "../models/TestAttempt.js";
import { Doubt } from "../support/models.js";
import { containsRx, paged, parsePage, skipOf } from "../util/paging.js";
import { todayYmd, zonedDayEndExclusiveUtc, zonedDayStartUtc } from "../util/scheduleTime.js";
import { myHomeworkFilter } from "./homework.js";
import { canHost, isId, maskPhone, mySessionsFilter, requireScope, type Scope } from "./scope.js";

/** Read-only views of the teacher's own courses, batches, classes and students. */
export const teachPanelRouter = Router();

const OVERRUN_MS = 60 * 60_000;
const DAY_MS = 864e5;
const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));

type CourseMini = { _id: mongoose.Types.ObjectId; title: string; marketingTitle?: string; thumbnailUrl?: string };
const courseTitle = (c: Partial<CourseMini> | null | undefined) => c?.marketingTitle || c?.title || "Program";

function batchStatus(b: { startsAt: Date; endsAt: Date }, now = Date.now()) {
  if (now < b.startsAt.getTime()) return "upcoming" as const;
  if (now > b.endsAt.getTime()) return "past" as const;
  return "running" as const;
}

async function batchInfo(batchIds: unknown[]) {
  const rows = await CourseBatch.find({ _id: { $in: batchIds } })
    .populate<{ course: CourseMini | null }>("course", "title marketingTitle")
    .lean();
  return new Map(rows.map((b) => [String(b._id), b]));
}

async function countBy(model: typeof LiveAttendance | typeof Enrollment, field: string, ids: unknown[], extra = {}) {
  if (!ids.length) return new Map<string, number>();
  const rows = await (model as typeof LiveAttendance).aggregate<{ _id: mongoose.Types.ObjectId; n: number }>([
    { $match: { [field]: { $in: ids.map(oid) }, ...extra } },
    { $group: { _id: `$${field}`, n: { $sum: 1 } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), r.n]));
}

/** One row per class, the same shape everywhere in the panel. */
async function classRows(sessions: ClassSessionDoc[]) {
  const ids = sessions.map((s) => s._id);
  const [lives, batches, attended, enrolled, homework] = await Promise.all([
    LiveClass.find({ session: { $in: ids } }).lean(),
    batchInfo([...new Set(sessions.map((s) => String(s.batch)))]),
    countBy(LiveAttendance, "session", ids),
    countBy(Enrollment, "batch", [...new Set(sessions.map((s) => String(s.batch)))], { status: "active" }),
    CourseAssignment.aggregate<{ _id: mongoose.Types.ObjectId; n: number }>([
      { $match: { session: { $in: ids }, isActive: true } },
      { $group: { _id: "$session", n: { $sum: 1 } } },
    ]),
  ]);
  const liveBy = new Map(lives.map((l) => [String(l.session), l as LiveClassDoc]));
  const hwBy = new Map(homework.map((h) => [String(h._id), h.n]));
  return sessions.map((s) => {
    const id = s._id.toString();
    const live = liveBy.get(id);
    const b = batches.get(String(s.batch));
    return {
      id,
      batchId: String(s.batch),
      batchCode: b?.code ?? "",
      courseId: b?.course ? String(b.course._id) : "",
      courseTitle: courseTitle(b?.course),
      title: s.title,
      subject: s.subject,
      teacherName: s.teacherName,
      startsAt: s.startsAt.toISOString(),
      durationMinutes: s.durationMinutes,
      phase: phaseOf(s, live),
      startedAt: live?.startedAt?.toISOString() ?? null,
      endedAt: live?.endedAt?.toISOString() ?? null,
      recordingUrl: live?.recordingUrl ?? "",
      attachments: (live?.attachments ?? []).map((a) => ({ title: a.title ?? "", url: a.url ?? "" })),
      attended: attended.get(id) ?? 0,
      enrolled: enrolled.get(String(s.batch)) ?? 0,
      homework: hwBy.get(id) ?? 0,
    };
  });
}
export type ClassRow = Awaited<ReturnType<typeof classRows>>[number];

/** Classes that have not finished: not ended in the studio, and live or not yet past their end plus an hour. */
async function phaseFilters(mine: Record<string, unknown>) {
  const ids = await ClassSession.distinct("_id", mine);
  const [ended, live] = await Promise.all([
    LiveClass.distinct("session", { session: { $in: ids }, status: "ended" }),
    LiveClass.distinct("session", { session: { $in: ids }, status: "live" }),
  ]);
  const now = new Date();
  const notOver = { $expr: { $gt: [{ $add: ["$startsAt", { $multiply: ["$durationMinutes", 60_000] }, OVERRUN_MS] }, now] } };
  const over = { $expr: { $lte: [{ $add: ["$startsAt", { $multiply: ["$durationMinutes", 60_000] }, OVERRUN_MS] }, now] } };
  return {
    ids,
    upcoming: { _id: { $in: ids, $nin: ended }, $or: [{ _id: { $in: live } }, notOver] },
    past: { _id: { $in: ids }, $or: [{ _id: { $in: ended } }, { _id: { $nin: live }, ...over }] },
  };
}

teachPanelRouter.get(
  "/overview",
  handle(async (req, res) => {
    const scope = await requireScope(req);
    const mine = await mySessionsFilter(scope);
    const tz = env.scheduleTz;
    const now = new Date();
    const today = todayYmd(tz, now);
    const dayStart = zonedDayStartUtc(today, tz);
    const dayEnd = zonedDayEndExclusiveUtc(today, tz);
    const weekEnd = new Date(now.getTime() + 7 * DAY_MS);
    const hw = myHomeworkFilter(scope);
    const [todayRows, weekRows, upcomingCount, soon, students, doubtsPending, homeworkToReview, homeworkOpen, testsLive, recent] =
      await Promise.all([
        ClassSession.find({ ...mine, startsAt: { $gte: dayStart, $lt: dayEnd } }).sort({ startsAt: 1 }).limit(30).lean(),
        ClassSession.find({ ...mine, startsAt: { $gte: dayEnd, $lt: weekEnd } }).sort({ startsAt: 1 }).limit(40).lean(),
        ClassSession.countDocuments({ ...mine, startsAt: { $gte: now, $lt: weekEnd } }),
        ClassSession.find({ ...mine, startsAt: { $gte: new Date(now.getTime() - 5 * 3_600_000) } }).sort({ startsAt: 1 }).limit(20).lean(),
        scope.batchIds.length ? Enrollment.distinct("user", { batch: { $in: scope.batchIds }, status: "active" }) : [],
        Doubt.countDocuments({ batch: { $in: scope.batchIds }, answeredAt: null }),
        CourseAssignment.countDocuments({ ...hw, isActive: true, dueAt: { $gte: new Date(now.getTime() - 7 * DAY_MS), $lt: now } }),
        CourseAssignment.countDocuments({ ...hw, isActive: true, dueAt: { $gte: now } }),
        Test.countDocuments({ createdByTeacher: scope.me.teacherId, isActive: true }),
        ClassSession.find({ ...mine, startsAt: { $lt: now, $gte: new Date(now.getTime() - 60 * DAY_MS) } })
          .sort({ startsAt: -1 })
          .limit(40)
          .lean(),
      ]);
    const endedIds = new Set(
      (await LiveClass.distinct("session", { session: { $in: recent.map((s) => s._id) }, status: "ended" })).map(String),
    );
    const recentEnded = recent.filter((s) => endedIds.has(String(s._id))).slice(0, 5);
    const [todayDto, weekDto, soonDto, recentDto] = await Promise.all([
      classRows(todayRows as ClassSessionDoc[]),
      classRows(weekRows as ClassSessionDoc[]),
      classRows(soon as ClassSessionDoc[]),
      classRows(recentEnded as ClassSessionDoc[]),
    ]);
    const ratings = await LiveAttendance.aggregate<{ _id: mongoose.Types.ObjectId; avg: number | null }>([
      { $match: { session: { $in: recentEnded.map((s) => s._id) }, rating: { $ne: null } } },
      { $group: { _id: "$session", avg: { $avg: "$rating" } } },
    ]);
    const pollCounts = recentEnded.length
      ? new Map(
          (
            await LivePoll.aggregate<{ _id: mongoose.Types.ObjectId; n: number }>([
              { $match: { session: { $in: recentEnded.map((s) => s._id) } } },
              { $group: { _id: "$session", n: { $sum: 1 } } },
            ])
          ).map((r) => [String(r._id), r.n]),
        )
      : new Map<string, number>();
    const ratingBy = new Map(ratings.map((r) => [String(r._id), r.avg]));
    res.json({
      teacher: { name: scope.me.name, imageUrl: scope.me.imageUrl },
      today: todayDto,
      nextClass: soonDto.find((s) => s.phase !== "ended") ?? null,
      week: weekDto,
      stats: {
        todayClasses: todayDto.length,
        upcoming7d: upcomingCount,
        courses: scope.courseIds.length,
        students: students.length,
        doubtsPending,
        homeworkToReview,
        homeworkOpen,
        testsLive,
      },
      recentReports: recentDto.map((r) => ({
        ...r,
        polls: pollCounts.get(r.id) ?? 0,
        averageRating: ratingBy.get(r.id) != null ? Math.round(ratingBy.get(r.id)! * 10) / 10 : null,
      })),
    });
  }),
);

teachPanelRouter.get(
  "/courses",
  handle(async (req, res) => {
    const scope = await requireScope(req);
    const [courses, batches] = await Promise.all([
      Course.find({ _id: { $in: scope.courseIds } }).select("title marketingTitle thumbnailUrl track isActive").lean(),
      CourseBatch.find({ course: { $in: scope.courseIds } }).sort({ startsAt: -1 }).lean(),
    ]);
    const [students, nextBy] = await Promise.all([
      countBy(Enrollment, "batch", batches.map((b) => b._id), { status: "active" }),
      nextClassByBatch(scope, batches.map((b) => b._id)),
    ]);
    const now = Date.now();
    res.json({
      courses: courses
        .map((c) => {
          const own = batches.filter((b) => String(b.course) === String(c._id));
          const rows = own.map((b) => ({
            id: String(b._id),
            code: b.code,
            startsAt: b.startsAt.toISOString(),
            endsAt: b.endsAt.toISOString(),
            isActive: b.isActive !== false,
            status: batchStatus(b, now),
            students: students.get(String(b._id)) ?? 0,
            nextClass: nextBy.get(String(b._id)) ?? null,
          }));
          const next = rows
            .map((b) => b.nextClass)
            .filter((x): x is NonNullable<typeof x> => Boolean(x))
            .sort((a, b) => a.startsAt.localeCompare(b.startsAt))[0];
          return {
            id: String(c._id),
            title: courseTitle(c),
            fullTitle: c.title,
            thumbnailUrl: c.thumbnailUrl ?? "",
            track: c.track,
            subjects: scope.subjectsByCourse.get(String(c._id)) ?? [],
            batches: rows,
            students: rows.reduce((n, b) => n + b.students, 0),
            runningBatches: rows.filter((b) => b.status === "running").length,
            nextClass: next ?? null,
          };
        })
        .sort((a, b) => a.title.localeCompare(b.title)),
    });
  }),
);

async function nextClassByBatch(scope: Scope, batchIds: unknown[]) {
  const mine = await mySessionsFilter(scope);
  const rows = await ClassSession.find({ ...mine, batch: { $in: batchIds }, startsAt: { $gte: new Date() } })
    .sort({ startsAt: 1 })
    .select("batch title subject startsAt durationMinutes")
    .limit(500)
    .lean();
  const out = new Map<string, { id: string; title: string; subject: string; startsAt: string }>();
  for (const s of rows) {
    const k = String(s.batch);
    if (!out.has(k)) out.set(k, { id: String(s._id), title: s.title, subject: s.subject, startsAt: s.startsAt.toISOString() });
  }
  return out;
}

const idParam = z.string().regex(/^[a-f\d]{24}$/i);

teachPanelRouter.get(
  "/classes",
  handle(async (req, res) => {
    const scope = await requireScope(req);
    const p = parsePage(req.query, {
      scope: z.enum(["upcoming", "past", "all"]).default("upcoming"),
      batchId: idParam.optional(),
      courseId: idParam.optional(),
      subject: z.string().trim().max(60).optional(),
    });
    if (p.batchId && !scope.hasBatch(p.batchId)) throw new HttpError(403, "This batch is not one of yours");
    if (p.courseId && !scope.hasCourse(p.courseId)) throw new HttpError(403, "This course is not one of yours");
    const mine = await mySessionsFilter(scope);
    const phases = await phaseFilters(mine);
    const filter: Record<string, unknown>[] = [p.scope === "all" ? { _id: { $in: phases.ids } } : phases[p.scope]];
    if (p.batchId) filter.push({ batch: oid(p.batchId) });
    if (p.courseId) filter.push({ batch: { $in: await CourseBatch.distinct("_id", { course: p.courseId }) } });
    if (p.subject) filter.push({ subject: p.subject });
    const rx = containsRx(p.q);
    if (rx) filter.push({ $or: [{ title: rx }, { subject: rx }] });
    const where = { $and: filter };
    const [total, rows] = await Promise.all([
      ClassSession.countDocuments(where),
      ClassSession.find(where)
        .sort({ startsAt: p.scope === "upcoming" ? 1 : -1 })
        .skip(skipOf(p))
        .limit(p.limit)
        .lean(),
    ]);
    res.json(paged(await classRows(rows as ClassSessionDoc[]), total, p));
  }),
);

/** A class the teacher hosts, with everything the class page needs. */
async function loadMyClass(scope: Scope, id: string | undefined) {
  if (!isId(id)) throw new HttpError(400, "Invalid class id");
  const session = await ClassSession.findById(id).lean();
  if (!session) throw new HttpError(404, "Class not found");
  const live = await LiveClass.findOne({ session: session._id }).lean();
  const ok = canHost(scope.me, session, live) && (session.teacher ? true : scope.hasBatch(session.batch));
  if (!ok) throw new HttpError(403, "This class is assigned to another teacher");
  return session as ClassSessionDoc;
}

teachPanelRouter.get(
  "/classes/:id",
  handle(async (req, res) => {
    const scope = await requireScope(req);
    const session = await loadMyClass(scope, req.params.id);
    const [row] = await classRows([session]);
    const homework = await CourseAssignment.find({ session: session._id }).sort({ dueAt: 1 }).lean();
    res.json({
      class: row,
      canEdit: row!.phase === "upcoming" || row!.phase === "lobby",
      homework: homework.map((h) => ({
        id: String(h._id),
        title: h.title,
        description: h.description ?? "",
        dueAt: h.dueAt.toISOString(),
        attachmentUrl: h.attachmentUrl ?? "",
        isActive: h.isActive !== false,
      })),
    });
  }),
);

/** Attendance, poll by poll results and the class leaderboard. */
teachPanelRouter.get(
  "/classes/:id/report",
  handle(async (req, res) => {
    const scope = await requireScope(req);
    const session = await loadMyClass(scope, req.params.id);
    const id = String(session._id);
    const [report, board, polls, answers] = await Promise.all([
      classReport(session),
      leaderboard(id, null),
      LivePoll.find({ session: session._id }).sort({ startedAt: 1 }).lean(),
      LivePollAnswer.find({ session: session._id }).select("poll optionIndex correct").lean(),
    ]);
    res.json({
      ...report,
      leaderboard: board.top,
      pollResults: polls.map((pl) => {
        const mineA = answers.filter((a) => String(a.poll) === String(pl._id));
        const counts = pl.options.map((_, i) => mineA.filter((a) => a.optionIndex === i).length);
        return {
          id: String(pl._id),
          question: pl.question,
          options: pl.options,
          correctIndex: pl.correctIndex,
          counts,
          answered: mineA.length,
          correct: mineA.filter((a) => a.correct).length,
        };
      }),
    });
  }),
);

teachPanelRouter.get(
  "/batches/:id/students",
  handle(async (req, res) => {
    const scope = await requireScope(req);
    const batchId = req.params.id;
    if (!isId(batchId)) throw new HttpError(400, "Invalid batch id");
    if (!scope.hasBatch(batchId)) throw new HttpError(403, "This batch is not one of yours");
    const p = parsePage(req.query);
    const batch = await CourseBatch.findById(batchId).populate<{ course: CourseMini | null }>("course", "title marketingTitle").lean();
    if (!batch) throw new HttpError(404, "Batch not found");

    const enrolments = await Enrollment.find({ batch: batch._id, status: "active" })
      .populate<{ user: { _id: mongoose.Types.ObjectId; childName?: string; childGrade?: number | null; phoneE164?: string } | null }>(
        "user",
        "childName childGrade phoneE164",
      )
      .lean();
    const rx = containsRx(p.q);
    const all = enrolments
      .filter((e) => e.user && (!rx || rx.test(e.user.childName ?? "")))
      .sort((a, b) => (a.user!.childName ?? "").localeCompare(b.user!.childName ?? ""));
    const page = all.slice(skipOf(p), skipOf(p) + p.limit);
    const users = page.map((e) => e.user!._id);

    // Held = started in the studio and already begun; attendance % is out of those.
    const held = await LiveClass.distinct("session", {
      session: { $in: await ClassSession.distinct("_id", { batch: batch._id, startsAt: { $lte: new Date() } }) },
      startedAt: { $ne: null },
    });
    const [attendance, tests] = await Promise.all([
      LiveAttendance.aggregate<{ _id: mongoose.Types.ObjectId; n: number }>([
        { $match: { session: { $in: held }, user: { $in: users } } },
        { $group: { _id: "$user", n: { $sum: 1 } } },
      ]),
      Test.find({ courseIds: batch.course?._id }).select("_id title").lean(),
    ]);
    const attempts = tests.length
      ? await TestAttempt.find({ user: { $in: users }, test: { $in: tests.map((t) => t._id) }, status: "submitted" })
          .sort({ submittedAt: -1 })
          .select("user test result.totalScore result.maxScore submittedAt")
          .lean()
      : [];
    const testTitle = new Map(tests.map((t) => [String(t._id), t.title]));
    const attBy = new Map(attendance.map((a) => [String(a._id), a.n]));
    const lastBy = new Map<string, (typeof attempts)[number]>();
    for (const a of attempts) if (!lastBy.has(String(a.user))) lastBy.set(String(a.user), a);

    res.json({
      batch: {
        id: String(batch._id),
        code: batch.code,
        courseId: batch.course ? String(batch.course._id) : "",
        courseTitle: courseTitle(batch.course),
        startsAt: batch.startsAt.toISOString(),
        endsAt: batch.endsAt.toISOString(),
        status: batchStatus(batch),
        classesHeld: held.length,
      },
      ...paged(
        page.map((e) => {
          const u = e.user!;
          const last = lastBy.get(String(u._id));
          const attended = attBy.get(String(u._id)) ?? 0;
          return {
            userId: String(u._id),
            name: u.childName || "Student",
            grade: u.childGrade ?? null,
            phone: maskPhone(u.phoneE164),
            joinedAt: new Date(e.purchasedAt).toISOString(),
            attended,
            attendancePct: held.length ? Math.round((attended / held.length) * 100) : null,
            lastTest: last?.result
              ? {
                  title: testTitle.get(String(last.test)) ?? "Test",
                  score: last.result.totalScore,
                  maxScore: last.result.maxScore,
                  at: last.submittedAt?.toISOString() ?? null,
                }
              : null,
          };
        }),
        all.length,
        p,
      ),
    });
  }),
);

teachPanelRouter.get(
  "/profile",
  handle(async (req, res) => {
    const scope = await requireScope(req);
    const t = await Teacher.findById(scope.me.teacherId).select("+phoneE164").lean();
    const courses = await Course.find({ _id: { $in: scope.courseIds } }).select("title marketingTitle").lean();
    res.json({
      name: t?.name ?? scope.me.name,
      imageUrl: t?.imageUrl ?? "",
      bioLine: t?.bioLine ?? "",
      subjects: t?.subjectExpertise ?? [],
      highlights: t?.highlights ?? [],
      phone: maskPhone(t?.phoneE164),
      courses: courses.map((c) => ({
        id: String(c._id),
        title: courseTitle(c),
        subjects: scope.subjectsByCourse.get(String(c._id)) ?? [],
      })),
    });
  }),
);
