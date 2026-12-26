import type { Request } from "express";
import mongoose from "mongoose";
import { HttpError } from "../../live/service.js";
import { writeAdminAudit } from "../../services/auditService.js";

export type CourseInfo = { _id: unknown; title: string; marketingTitle?: string; slug?: string } | null;
export type BatchInfo = { _id: unknown; code: string; course: CourseInfo } | null;

/** "Learn Maths · MP26": the name staff know a batch by. */
export const batchLabel = (b: BatchInfo) =>
  b ? `${b.course?.marketingTitle || b.course?.title || "Program"} · ${b.code}` : "Deleted batch";

export const courseName = (c: CourseInfo) => c?.marketingTitle || c?.title || "Deleted course";

/** Populate spec for `batch` with its course name. */
export const withBatchCourse = {
  path: "batch",
  select: "code course startsAt endsAt isActive",
  populate: { path: "course", select: "title marketingTitle slug" },
};

export const oid = (id: unknown) => new mongoose.Types.ObjectId(String(id));

export function requireOid(id: unknown, what = "id"): mongoose.Types.ObjectId {
  if (typeof id !== "string" || !mongoose.isValidObjectId(id)) throw new HttpError(400, `Invalid ${what}`);
  return oid(id);
}

export const audit = (req: Request, action: string, entityType: string, entityId = "", summary = "") =>
  writeAdminAudit({ actorAdminId: req.admin!.id, action, entityType, entityId, summary, ip: req.ip });

export const rupees = (paise: number | null | undefined) => Math.round(Number(paise ?? 0)) / 100;

export const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

/** Latest of several dates, or null. */
export function latest(...dates: (Date | string | null | undefined)[]): string | null {
  const t = dates.map((d) => (d ? new Date(d).getTime() : 0)).filter((n) => Number.isFinite(n) && n > 0);
  return t.length ? new Date(Math.max(...t)).toISOString() : null;
}
