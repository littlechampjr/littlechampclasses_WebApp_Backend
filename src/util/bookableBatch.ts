import { env } from "../env.js";
import { todayYmd, zonedDayStartUtc } from "./scheduleTime.js";

/**
 * Batches a family may still book or buy: active and not yet over.
 * A batch that ends today stays bookable until the day is out (school time zone).
 * Enrolled learners' own screens do not use this: they keep seeing the batch they joined.
 */
export function bookableBatchFilter(now = new Date()) {
  return {
    isActive: true,
    endsAt: { $gte: zonedDayStartUtc(todayYmd(env.scheduleTz, now), env.scheduleTz) },
  };
}
