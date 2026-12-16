import { Enrollment } from "../models/Enrollment.js";
import type { ClassSessionDoc } from "../models/ClassSession.js";
import { LiveAttendance, LivePoll, LivePollAnswer } from "./models.js";

/** Who came, for how long, how they did in polls and what they thought of the class. */
export async function classReport(session: Pick<ClassSessionDoc, "_id" | "batch">) {
  const [enrolled, attendance, answers, polls] = await Promise.all([
    Enrollment.find({ batch: session.batch, status: "active" })
      .populate<{ user: { _id: unknown; childName?: string } | null }>("user", "childName")
      .lean(),
    LiveAttendance.find({ session: session._id })
      .populate<{ user: { _id: unknown; childName?: string } | null }>("user", "childName")
      .lean(),
    LivePollAnswer.find({ session: session._id }).select("user correct").lean(),
    LivePoll.countDocuments({ session: session._id }),
  ]);
  const students = new Map<
    string,
    { userId: string; name: string; attended: boolean; minutes: number; answered: number; correct: number; rating: number | null }
  >();
  // Attendance second: it also covers a child whose enrolment has ended since.
  for (const { user } of [...enrolled, ...attendance]) {
    if (!user) continue;
    const userId = String(user._id);
    students.set(userId, { userId, name: user.childName || "Student", attended: false, minutes: 0, answered: 0, correct: 0, rating: null });
  }
  for (const a of attendance) {
    const s = a.user && students.get(String(a.user._id));
    if (s) Object.assign(s, { attended: true, minutes: Math.round(a.secondsPresent / 60), rating: a.rating ?? null });
  }
  for (const a of answers) {
    const s = students.get(String(a.user));
    if (!s) continue;
    s.answered += 1;
    if (a.correct) s.correct += 1;
  }
  const rows = [...students.values()].sort((a, b) => Number(b.attended) - Number(a.attended) || a.name.localeCompare(b.name));
  const ratings = rows.flatMap((r) => (r.rating ? [r.rating] : []));
  return {
    polls,
    attended: rows.filter((r) => r.attended).length,
    averageRating: ratings.length ? Math.round((ratings.reduce((a, b) => a + b, 0) / ratings.length) * 10) / 10 : null,
    students: rows,
  };
}
