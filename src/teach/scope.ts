import type { Request } from "express";
import mongoose from "mongoose";
import { ClassSession } from "../models/ClassSession.js";
import { CourseBatch } from "../models/CourseBatch.js";
import { CourseTeacher } from "../models/CourseTeacher.js";
import { currentUser, findTeacher } from "../live/http.js";
import { LiveClass } from "../live/models.js";
import { HttpError } from "../live/service.js";

export type Me = { userId: string; teacherId: string; name: string; imageUrl: string };

/** Studio access is an active teacher in the admin panel whose mobile number is this account's. */
export async function requireTeacher(req: Request): Promise<Me> {
  const user = await currentUser(req);
  const teacher = await findTeacher(user.phoneE164);
  if (!teacher) throw new HttpError(403, "This account does not have teacher access");
  return { userId: req.userId!, teacherId: String(teacher._id), name: teacher.name, imageUrl: teacher.imageUrl ?? "" };
}

const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));
export const isId = (v: unknown): v is string => typeof v === "string" && /^[a-f\d]{24}$/i.test(v);

export type Scope = {
  me: Me;
  courseIds: mongoose.Types.ObjectId[];
  /** Subject lines from the course faculty list, per course id. */
  subjectsByCourse: Map<string, string[]>;
  batchIds: mongoose.Types.ObjectId[];
  hasCourse: (id: unknown) => boolean;
  hasBatch: (id: unknown) => boolean;
};

/**
 * A teacher's courses are those the admin listed them on as faculty, plus any course in which the
 * timetable assigns them a class. Their batches are every batch of those courses.
 */
export async function scopeOf(me: Me): Promise<Scope> {
  const [links, assignedBatches] = await Promise.all([
    CourseTeacher.find({ teacher: me.teacherId }).select("course subjectLabel").lean(),
    ClassSession.distinct("batch", { teacher: me.teacherId }),
  ]);
  const viaTimetable = assignedBatches.length
    ? await CourseBatch.distinct("course", { _id: { $in: assignedBatches } })
    : [];
  const subjectsByCourse = new Map<string, string[]>();
  for (const l of links) {
    const key = String(l.course);
    const list = subjectsByCourse.get(key) ?? [];
    if (l.subjectLabel && !list.includes(l.subjectLabel)) list.push(l.subjectLabel);
    subjectsByCourse.set(key, list);
  }
  for (const c of viaTimetable) if (!subjectsByCourse.has(String(c))) subjectsByCourse.set(String(c), []);
  const courseIds = [...subjectsByCourse.keys()].map(oid);
  const batchIds = courseIds.length ? await CourseBatch.distinct("_id", { course: { $in: courseIds } }) : [];
  const courseSet = new Set(courseIds.map(String));
  const batchSet = new Set(batchIds.map(String));
  return {
    me,
    courseIds,
    subjectsByCourse,
    batchIds: batchIds.map(oid),
    hasCourse: (id) => courseSet.has(String(id)),
    hasBatch: (id) => batchSet.has(String(id)),
  };
}

export async function requireScope(req: Request): Promise<Scope> {
  return scopeOf(await requireTeacher(req));
}

/**
 * Mongo filter for the classes a teacher hosts: the ones the timetable gives them, and unassigned
 * classes in their batches that nobody else has started.
 */
export async function mySessionsFilter(scope: Scope): Promise<Record<string, unknown>> {
  const unassigned = scope.batchIds.length
    ? await ClassSession.distinct("_id", { teacher: null, batch: { $in: scope.batchIds } })
    : [];
  const takenByOthers = unassigned.length
    ? await LiveClass.distinct("session", { session: { $in: unassigned }, teacher: { $nin: [null, oid(scope.me.userId)] } })
    : [];
  const taken = new Set(takenByOthers.map(String));
  const open = unassigned.filter((id) => !taken.has(String(id)));
  return { $or: [{ teacher: oid(scope.me.teacherId) }, { _id: { $in: open } }] };
}

/** "98xxxxx918": enough for a teacher to tell two parents apart, not enough to call them. */
export function maskPhone(e164: string | undefined | null): string {
  const d = String(e164 ?? "").replace(/\D/g, "");
  const national = d.length > 10 ? d.slice(-10) : d;
  if (national.length < 6) return "xxxxxxxxxx";
  return `${national.slice(0, 2)}${"x".repeat(national.length - 5)}${national.slice(-3)}`;
}

/**
 * The teacher assigned in the timetable hosts. An unassigned class belongs to whoever of the
 * course's teachers starts it first (the course check is in `loadForHost`).
 */
export function canHost(
  me: { userId: string; teacherId: string },
  session: { teacher?: unknown },
  live: { teacher?: unknown } | null | undefined,
): boolean {
  if (session.teacher) return String(session.teacher) === me.teacherId;
  return !live?.teacher || String(live.teacher) === me.userId;
}
