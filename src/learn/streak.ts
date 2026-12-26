import { addDays } from "date-fns";
import type mongoose from "mongoose";
import { env } from "../env.js";
import { LiveAttendance } from "../live/models.js";
import { TestAttempt } from "../models/TestAttempt.js";
import { todayYmd, weekRangeUtcFromMondayContaining, weekdayShortInTz, ymdInTz, zonedDayStartUtc } from "../util/scheduleTime.js";
import { LearningDay } from "./models.js";

/** A day counts when the child learned this long: watched, attended or tested. */
export const STREAK_MIN_SECONDS = 5 * 60;
const LOOKBACK_DAYS = 400;

/**
 * Days in a row with at least STREAK_MIN_SECONDS of learning.
 * Today not done yet does not break the streak: it still counts from yesterday.
 */
export async function learningStreak(userId: mongoose.Types.ObjectId) {
  const tz = env.scheduleTz;
  const today = todayYmd(tz);
  const since = addDays(zonedDayStartUtc(today, tz), -LOOKBACK_DAYS);

  const [attendance, tests, selfStudy] = await Promise.all([
    LiveAttendance.find({ user: userId, firstJoinedAt: { $gte: since } }).select("firstJoinedAt secondsPresent").lean(),
    TestAttempt.find({ user: userId, status: "submitted", submittedAt: { $gte: since } })
      .select("submittedAt result.timeTakenSec")
      .lean(),
    LearningDay.find({ user: userId, ymd: { $gte: ymdInTz(since, tz) } }).select("ymd videoSeconds").lean(),
  ]);

  const seconds = new Map<string, number>();
  const add = (ymd: string, sec: number) => seconds.set(ymd, (seconds.get(ymd) ?? 0) + sec);
  for (const a of attendance) add(ymdInTz(a.firstJoinedAt, tz), a.secondsPresent);
  // A finished test always counts, however quick.
  for (const t of tests) add(ymdInTz(t.submittedAt!, tz), Math.max(STREAK_MIN_SECONDS, t.result?.timeTakenSec ?? 0));
  for (const d of selfStudy) add(d.ymd, d.videoSeconds);
  const active = (ymd: string) => (seconds.get(ymd) ?? 0) >= STREAK_MIN_SECONDS;

  const dayBefore = (ymd: string) => ymdInTz(addDays(zonedDayStartUtc(ymd, tz), -1), tz);
  let cursor = active(today) ? today : dayBefore(today);
  let current = 0;
  while (active(cursor) && current < LOOKBACK_DAYS) {
    current += 1;
    cursor = dayBefore(cursor);
  }

  let best = 0;
  let run = 0;
  let prev: string | null = null;
  for (const ymd of [...seconds.keys()].filter(active).sort()) {
    run = prev && dayBefore(ymd) === prev ? run + 1 : 1;
    best = Math.max(best, run);
    prev = ymd;
  }

  const { weekStartUtc } = weekRangeUtcFromMondayContaining(today, tz);
  const week = Array.from({ length: 7 }, (_, i) => {
    const at = addDays(weekStartUtc, i);
    const ymd = ymdInTz(at, tz);
    return { ymd, weekdayShort: weekdayShortInTz(at, tz), active: active(ymd), isToday: ymd === today };
  });

  const todaySeconds = seconds.get(today) ?? 0;
  return {
    current,
    best: Math.max(best, current),
    activeToday: active(today),
    minutesToday: Math.floor(todaySeconds / 60),
    minutesNeeded: STREAK_MIN_SECONDS / 60,
    week,
  };
}

export type Streak = Awaited<ReturnType<typeof learningStreak>>;
