/**
 * Admin panel: paged lists, the student 360 view, the leads pipeline, bulk timetables,
 * and that families are only offered batches that are not over yet.
 * npm test
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { MongoMemoryServer } from "mongodb-memory-server";

let mongo: MongoMemoryServer;
let base = "";
let server: import("node:http").Server;
let adminToken = "";
let courseId = "";
let batchId = "";
let pastBatchId = "";
let studentId = "";
let leadId = "";

type Json = Record<string, any>;
async function call(method: string, path: string, token?: string, body?: unknown): Promise<{ status: number; body: Json }> {
  const res = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Json };
}

before(async () => {
  mongo = await MongoMemoryServer.create();
  Object.assign(process.env, {
    MONGODB_URI: mongo.getUri("test"),
    JWT_SECRET: "test-secret",
    ADMIN_JWT_SECRET: "test-admin-secret",
    VERCEL: "1",
    OTP_PEPPER: "pepper",
    SMS_PROVIDER: "mock",
    SCHEDULE_TZ: "Asia/Kolkata",
  });
  const app = (await import("../src/index.js")).default;
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await (await import("../src/db.js")).connectDb();

  const { Admin } = await import("../src/models/Admin.js");
  const jwt = (await import("jsonwebtoken")).default;
  const root = await Admin.create({ email: "sales@example.com", passwordHash: "x", role: "admin" });
  adminToken = jwt.sign({ typ: "admin", role: "admin", email: root.email }, process.env.ADMIN_JWT_SECRET!, { subject: String(root._id) });

  const { Course } = await import("../src/models/Course.js");
  const { CourseBatch } = await import("../src/models/CourseBatch.js");
  const { Enrollment } = await import("../src/models/Enrollment.js");
  const { User } = await import("../src/models/User.js");
  const { BookDemoEnrollment } = await import("../src/models/BookDemoEnrollment.js");
  const { InterestedUser } = await import("../src/models/InterestedUser.js");
  const course = await Course.create({
    title: "Learn English", slug: "learn-english", description: "d", detailDescription: "d", track: "english", bookDemoEnabled: true, pricePaise: 100,
  });
  courseId = String(course._id);
  const open = await CourseBatch.create({ course: course._id, code: "OPEN", startsAt: new Date(Date.now() - 864e5), endsAt: new Date(Date.now() + 30 * 864e5) });
  const past = await CourseBatch.create({ course: course._id, code: "OLD", startsAt: new Date(Date.now() - 90 * 864e5), endsAt: new Date(Date.now() - 60 * 864e5) });
  batchId = String(open._id);
  pastBatchId = String(past._id);

  // 12 children, so the default page of 10 leaves 2 for page two.
  for (let i = 0; i < 12; i++) {
    const u = await User.create({ phoneE164: `+9191000001${String(i).padStart(2, "0")}`, childName: `Kid ${i}`, childGrade: 3, profileComplete: true });
    if (i === 0) {
      studentId = String(u._id);
      await Enrollment.create({ user: u._id, batch: open._id, source: "book_demo", purchasedAt: new Date() });
    }
  }
  const lead = await BookDemoEnrollment.create({ phoneE164: "+919100000100", course: course._id, batch: open._id, grade: 3, amountPaise: 100, status: "paid" });
  leadId = String(lead._id);
  await BookDemoEnrollment.create({ phoneE164: "+919100000199", course: course._id, batch: open._id, grade: 5, amountPaise: 100, status: "draft" });
  await InterestedUser.create({ phone: "9100000150", course: course._id, courseSlug: "learn-english" });
});

after(async () => {
  server.close();
  await (await import("mongoose")).default.disconnect();
  await mongo.stop();
});

test("admin lists are paged on the server, 10 a page by default", async () => {
  const first = await call("GET", "/api/admin/students", adminToken);
  assert.equal(first.status, 200);
  assert.deepEqual([first.body.items.length, first.body.total, first.body.page, first.body.limit], [10, 12, 1, 10]);
  const second = await call("GET", "/api/admin/students?page=2", adminToken);
  assert.equal(second.body.items.length, 2);
  const byPhone = await call("GET", "/api/admin/students?q=91000001%2005", adminToken);
  assert.deepEqual(byPhone.body.items.map((s: Json) => s.name), ["Kid 5"]);
  const enrolled = await call("GET", "/api/admin/students?enrolled=1", adminToken);
  assert.deepEqual(enrolled.body.items.map((s: Json) => [s.name, s.courseCount]), [["Kid 0", 1]]);
  assert.equal((await call("GET", "/api/admin/students?limit=1000", adminToken)).status, 400);
});

test("the student page shows programs, payments, classes and a timeline", async () => {
  const r = await call("GET", `/api/admin/students/${studentId}`, adminToken);
  assert.equal(r.status, 200);
  assert.equal(r.body.enrollments[0].batchCode, "OPEN");
  assert.equal(r.body.enrollments[0].source, "book_demo");
  const classes = await call("GET", `/api/admin/students/${studentId}/classes?when=upcoming`, adminToken);
  assert.equal(classes.status, 200);
  const timeline = await call("GET", `/api/admin/students/${studentId}/timeline`, adminToken);
  assert.ok(timeline.body.items.some((e: Json) => e.type === "signup"));
  assert.ok(timeline.body.items.some((e: Json) => e.type === "enrolment"));
});

test("leads combine demo bookings and interest sign-ups, and keep the call history", async () => {
  const all = await call("GET", "/api/admin/leads", adminToken);
  assert.equal(all.status, 200, JSON.stringify(all.body));
  assert.equal(all.body.total, 3);
  assert.deepEqual(new Set(all.body.items.map((l: Json) => l.kind)), new Set(["book_demo", "interest"]));
  const interest = all.body.items.find((l: Json) => l.kind === "interest");
  assert.equal(interest.phone, "+919100000150");

  const path = `/api/admin/leads/book_demo/${leadId}`;
  assert.equal((await call("POST", `${path}/activity`, adminToken, {})).status, 400);
  const tomorrow = new Date(Date.now() + 864e5).toISOString();
  const logged = await call("POST", `${path}/activity`, adminToken, { callStatus: "call_back", note: "Mother asked to call at 6", nextFollowUpAt: tomorrow });
  assert.equal(logged.status, 200, JSON.stringify(logged.body));
  const detail = await call("GET", path, adminToken);
  assert.equal(detail.body.lead.callStatus, "call_back");
  assert.equal(detail.body.lead.attempts, 1);
  assert.equal(detail.body.history[0].note, "Mother asked to call at 6");
  assert.equal(detail.body.history[0].adminEmail, "sales@example.com");

  const callBack = await call("GET", "/api/admin/leads?callStatus=call_back", adminToken);
  assert.deepEqual(callBack.body.items.map((l: Json) => l.id), [leadId]);
  const fresh = await call("GET", "/api/admin/leads?callStatus=new", adminToken);
  assert.equal(fresh.body.total, 2);
  const paid = await call("GET", "/api/admin/leads?status=paid", adminToken);
  assert.equal(paid.body.total, 1);

  // Converting closes the reminder.
  await call("POST", `${path}/activity`, adminToken, { callStatus: "converted" });
  assert.equal((await call("GET", path, adminToken)).body.lead.nextFollowUpAt, null);
  const summary = await call("GET", "/api/admin/leads/summary", adminToken);
  assert.equal(summary.body.byCallStatus.converted, 1);
  assert.equal(summary.body.total, 3);
});

test("a timetable can be planned for weeks at once, without doubling up", async () => {
  const start = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date(Date.now() + 864e5));
  const plan = { startDate: start, weekdays: [1, 3, 5], time: "17:00", weeks: 2, durationMinutes: 45, subject: "English", title: "Phonics {n}" };
  const made = await call("POST", `/api/admin/batches/${batchId}/sessions/bulk`, adminToken, plan);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.created, 6);
  const again = await call("POST", `/api/admin/batches/${batchId}/sessions/bulk`, adminToken, plan);
  assert.deepEqual([again.body.created, again.body.skipped], [0, 6]);
  const list = await call("GET", `/api/admin/batches/${batchId}/sessions?when=upcoming`, adminToken);
  assert.equal(list.body.total, 6);
  // 17:00 in India is 11:30 UTC.
  assert.ok(list.body.items.every((s: Json) => new Date(s.startsAt).toISOString().endsWith("T11:30:00.000Z")));
  assert.equal(list.body.items[0].title, "Phonics 1");
});

test("a new course without the course-page text is a clear 400, not a server error", async () => {
  const r = await call("POST", "/api/admin/courses", adminToken, {
    title: "New", slug: "new-course", description: "Short", track: "maths", pricePaise: 100,
  });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /detailDescription/);
});

test("families are only offered batches that are not over yet", async () => {
  const one = await call("GET", "/api/courses/learn-english");
  assert.deepEqual(one.body.course.batches.map((b: Json) => b.code), ["OPEN"]);
  const old = await call("POST", "/api/book-demo/send-otp", undefined, { phone: "9100000177", courseSlug: "learn-english", batchId: pastBatchId, grade: 3 });
  assert.equal(old.status, 404, JSON.stringify(old.body));
  assert.match(old.body.error, /no longer open/);
  // The admin still sees both.
  const batches = await call("GET", `/api/admin/courses/${courseId}/batches`, adminToken);
  assert.equal(batches.body.total, 2);
});

test("course materials list held classes, and can be narrowed to those with a recording", async () => {
  const { ClassSession } = await import("../src/models/ClassSession.js");
  const { LiveClass } = await import("../src/live/models.js");
  const held = await ClassSession.create({
    batch: batchId, title: "Held", subject: "English", startsAt: new Date(Date.now() - 2 * 864e5), durationMinutes: 45,
  });
  await ClassSession.create({ batch: batchId, title: "Not recorded", subject: "English", startsAt: new Date(Date.now() - 864e5), durationMinutes: 45 });
  await LiveClass.create({ session: held._id, status: "ended", startedAt: held.startsAt, endedAt: new Date(), recordingUrl: "https://example.com/r.mp4" });
  const all = await call("GET", `/api/admin/courses/${courseId}/materials`, adminToken);
  assert.equal(all.status, 200, JSON.stringify(all.body));
  assert.equal(all.body.total, 2);
  const rec = await call("GET", `/api/admin/courses/${courseId}/materials?has=recording`, adminToken);
  assert.deepEqual(rec.body.items.map((m: Json) => [m.title, m.recordingUrl, m.heldInStudio]), [["Held", "https://example.com/r.mp4", true]]);
  const bad = await call("GET", `/api/admin/courses/${courseId}/materials?has=nope`, adminToken);
  assert.equal(bad.status, 400);
});
