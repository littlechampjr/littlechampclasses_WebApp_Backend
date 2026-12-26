import { addDays } from "date-fns";
import mongoose from "mongoose";
import { env } from "../env.js";
import { LiveAttendance, LiveClass, LiveHand, LiveMessage, LivePoll, LivePollAnswer } from "../live/models.js";
import { HttpError } from "../live/service.js";
import { ClassSession } from "../models/ClassSession.js";
import { Enrollment } from "../models/Enrollment.js";
import { TestAttempt } from "../models/TestAttempt.js";
import {
  dayMonthLabelInTz,
  todayYmd,
  weekRangeUtcFromMondayContaining,
  weekdayShortInTz,
  ymdInTz,
} from "../util/scheduleTime.js";
import { LearningDay } from "./models.js";

type Oid = mongoose.Types.ObjectId;

/** A day counts towards the daily goal at this many minutes of learning. */
export const DAILY_GOAL_MINUTES = 20;
/** How far back a parent can page through report cards. */
export const MAX_WEEKS_BACK = 26;

const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : 0);

export type ReportCard = Awaited<ReturnType<typeof buildReportCard>>;

/** Batches this child is (or was) in, newest first, for the batch picker. */
export async function reportBatches(userId: Oid) {
  const rows = await Enrollment.find({ user: userId, status: { $in: ["active", "expired"] } })
    .sort({ purchasedAt: -1 })
    .populate<{ batch: { _id: Oid; code: string; course: { title: string; marketingTitle?: string } | null } | null }>({
      path: "batch",
      select: "code course",
      populate: { path: "course", select: "title marketingTitle" },
    })
    .lean();
  return rows
    .filter((r) => r.batch)
    .map((r) => ({
      batchId: String(r.batch!._id),
      label: `${r.batch!.course?.marketingTitle || r.batch!.course?.title || "Program"} · ${r.batch!.code}`,
    }));
}

/**
 * One week (Monday to Sunday, schedule time zone) of a child's learning in one batch:
 * class quizzes, learning time, attendance and how much they took part in class.
 */
export async function buildReportCard(userId: Oid, batchIdRaw: string | undefined, weekOffset: number) {
  if (!Number.isInteger(weekOffset) || weekOffset > 0 || weekOffset < -MAX_WEEKS_BACK) {
    throw new HttpError(400, "That week is not available");
  }
  const tz = env.scheduleTz;
  const batches = await reportBatches(userId);
  if (batches.length === 0) throw new HttpError(404, "Join a program to get a report card");
  const batch = batchIdRaw ? batches.find((b) => b.batchId === batchIdRaw) : batches[0];
  if (!batch) throw new HttpError(404, "You are not in this batch");
  const batchOid = new mongoose.Types.ObjectId(batch.batchId);

  const anchor = addDays(new Date(), weekOffset * 7);
  const { weekStartUtc, weekEndExclusiveUtc } = weekRangeUtcFromMondayContaining(ymdInTz(anchor, tz), tz);
  const now = new Date();
  const today = todayYmd(tz);
  const days = Array.from({ length: 7 }, (_, i) => {
    const at = addDays(weekStartUtc, i);
    return { ymd: ymdInTz(at, tz), weekdayShort: weekdayShortInTz(at, tz), dateLabel: dayMonthLabelInTz(at, tz) };
  });
  // The current week is averaged over the days so far, not all seven.
  const daysSoFar = Math.max(1, days.filter((d) => d.ymd <= today).length);

  const sessions = await ClassSession.find({
    batch: batchOid,
    startsAt: { $gte: weekStartUtc, $lt: weekEndExclusiveUtc, $lte: now },
  })
    .select("_id subject startsAt")
    .lean();
  const heldIds = await LiveClass.find({
    session: { $in: sessions.map((s) => s._id) },
    startedAt: { $ne: null },
  }).distinct("session");
  const held = sessions.filter((s) => heldIds.some((h) => String(h) === String(s._id)));
  const heldOids = held.map((s) => s._id);
  const subjectOf = new Map(held.map((s) => [String(s._id), s.subject || "Other"]));

  const [classmates, attendance, polls, answers, messages, hands, tests, selfStudy] = await Promise.all([
    Enrollment.countDocuments({ batch: batchOid, status: "active" }),
    LiveAttendance.find({ session: { $in: heldOids } }).select("session user secondsPresent").lean(),
    LivePoll.find({ session: { $in: heldOids } }).select("_id session").lean(),
    LivePollAnswer.find({ session: { $in: heldOids } }).select("session user correct").lean(),
    LiveMessage.countDocuments({ session: { $in: heldOids }, user: userId, role: "student", deletedAt: null }),
    LiveHand.find({ session: { $in: heldOids }, user: userId }).select("stageCount").lean(),
    TestAttempt.find({ user: userId, status: "submitted", submittedAt: { $gte: weekStartUtc, $lt: weekEndExclusiveUtc } })
      .select("submittedAt result.timeTakenSec result.correct result.incorrect result.skipped")
      .lean(),
    LearningDay.find({ user: userId, ymd: { $gte: days[0]!.ymd, $lte: days[6]!.ymd } }).lean(),
  ]);

  const mine = (row: { user: unknown }) => String(row.user) === String(userId);
  const subjects = [...new Set(held.map((s) => s.subject || "Other"))].sort();
  const bySubject = <T>(fn: (subject: string) => T) => subjects.map((subject) => ({ subject, ...fn(subject) }));
  const inSubject = (subject: string) => (row: { session: unknown }) => subjectOf.get(String(row.session)) === subject;

  // Class quizzes
  const myAnswers = answers.filter(mine);
  const myCorrect = myAnswers.filter((a) => a.correct).length;
  const everyoneCorrect = answers.filter((a) => a.correct).length;

  // Attendance
  const myAttendance = attendance.filter(mine);
  const seatsHeld = held.length * Math.max(classmates, 1);

  // Learning time per day: live class + tests + recordings and Fun Zone videos.
  const secondsByDay = new Map(days.map((d) => [d.ymd, 0]));
  const add = (ymd: string, sec: number) => {
    if (secondsByDay.has(ymd)) secondsByDay.set(ymd, secondsByDay.get(ymd)! + sec);
  };
  const startedAt = new Map(held.map((s) => [String(s._id), s.startsAt]));
  for (const a of myAttendance) add(ymdInTz(startedAt.get(String(a.session))!, tz), a.secondsPresent);
  for (const t of tests) add(ymdInTz(t.submittedAt!, tz), t.result?.timeTakenSec ?? 0);
  for (const d of selfStudy) add(d.ymd, d.videoSeconds);
  const minutesByDay = days.map((d) => ({ ...d, minutes: Math.round(secondsByDay.get(d.ymd)! / 60) }));
  const totalMinutes = minutesByDay.reduce((n, d) => n + d.minutes, 0);
  const goalDays = minutesByDay.filter((d) => d.ymd <= today && d.minutes >= DAILY_GOAL_MINUTES).length;

  const stageCount = hands.reduce((n, h) => n + (h.stageCount ?? 0), 0);

  return {
    batch,
    batches,
    weekOffset,
    canGoBack: weekOffset > -MAX_WEEKS_BACK,
    weekLabel: `${days[0]!.dateLabel} – ${days[6]!.dateLabel}`,
    quizzes: {
      asked: polls.length,
      answered: myAnswers.length,
      correct: myCorrect,
      accuracyPct: pct(myCorrect, myAnswers.length),
      classAccuracyPct: pct(everyoneCorrect, answers.length),
      bySubject: bySubject((subject) => {
        const mineHere = myAnswers.filter(inSubject(subject));
        const right = mineHere.filter((a) => a.correct).length;
        return {
          asked: polls.filter(inSubject(subject)).length,
          answered: mineHere.length,
          correct: right,
          accuracyPct: pct(right, mineHere.length),
        };
      }),
    },
    learningTime: {
      totalMinutes,
      avgMinutesPerDay: Math.round(totalMinutes / daysSoFar),
      goalMinutes: DAILY_GOAL_MINUTES,
      goalDays,
      goalPct: pct(goalDays, daysSoFar),
      byDay: minutesByDay,
    },
    attendance: {
      held: held.length,
      attended: myAttendance.length,
      presentPct: pct(myAttendance.length, held.length),
      classPresentPct: pct(attendance.length, seatsHeld),
      bySubject: bySubject((subject) => {
        const heldHere = held.filter((s) => (s.subject || "Other") === subject).length;
        const attendedHere = myAttendance.filter(inSubject(subject)).length;
        return { held: heldHere, attended: attendedHere, presentPct: pct(attendedHere, heldHere) };
      }),
    },
    engagement: {
      chatMessages: messages,
      handsRaised: hands.length,
      cameOnStage: stageCount,
    },
    testsTaken: tests.length,
  };
}
