/**
 * End-to-end over HTTP with a throwaway MongoDB. Needs `livekit-server --dev` running.
 * npm test
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { MongoMemoryServer } from "mongodb-memory-server";

let mongo: MongoMemoryServer;
let base = "";
let server: import("node:http").Server;
const otps = new Map<string, string>();
const WEBHOOK_SECRET = "whsec_test";

type Json = Record<string, any>;
async function call(method: string, path: string, token?: string, body?: unknown): Promise<{ status: number; body: Json }> {
  const res = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Json };
}

/** Accounts are created directly: the OTP endpoint allows only 5 sends per IP. */
async function account(phone: string, childName: string) {
  const { User } = await import("../src/models/User.js");
  const jwt = (await import("jsonwebtoken")).default;
  const u = await User.create({ phoneE164: `+91${phone}`, childName, childGrade: 3, profileComplete: true });
  return { id: u._id.toString(), token: jwt.sign({ sub: u._id.toString() }, process.env.JWT_SECRET!) };
}

let asha: Awaited<ReturnType<typeof account>>;
let ravi: typeof asha, outsider: typeof asha, teacher: typeof asha, otherTeacher: typeof asha;
let sessionId = "";
let batchId = "";
let adminToken = "";

before(async () => {
  mongo = await MongoMemoryServer.create();
  Object.assign(process.env, {
    MONGODB_URI: mongo.getUri("test"),
    JWT_SECRET: "test-secret",
    ADMIN_JWT_SECRET: "test-admin-secret",
    VERCEL: "1", // index.ts exports the app without listening
    OTP_PEPPER: "pepper",
    RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
    // Without this a developer's .env would make the tests send real text messages.
    SMS_PROVIDER: "mock",
    LIVEKIT_URL: "ws://localhost:7880",
    LIVEKIT_API_KEY: "devkey",
    LIVEKIT_API_SECRET: "secret",
  });
  const info = console.info;
  console.info = (...a: unknown[]) => {
    const code = /\b(\d{6})\b/.exec(String(a[2] ?? ""))?.[1];
    if (a[0] === "[mock-sms]" && code) otps.set(String(a[1]), code);
    else info(...a);
  };
  const app = (await import("../src/index.js")).default;
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await (await import("../src/db.js")).connectDb();
  // Unique indexes enforce "one answer per learner"; wait for them.
  const m = await import("../src/live/models.js");
  await Promise.all([m.LivePollAnswer.init(), m.LiveHand.init(), m.LiveAttendance.init(), m.LiveClass.init()]);

  asha = await account("9000000001", "Asha");
  ravi = await account("9000000002", "Ravi");
  outsider = await account("9000000003", "Outsider");
  teacher = await account("9000000004", "");
  otherTeacher = await account("9000000005", "");
  const { Teacher } = await import("../src/models/Teacher.js");
  await Teacher.init();
  await Teacher.create([
    { phoneE164: "+919000000004", name: "Priya Ma'am" },
    { phoneE164: "+919000000005", name: "Other Sir" },
  ]);
  const { Admin } = await import("../src/models/Admin.js");
  const jwt = (await import("jsonwebtoken")).default;
  const root = await Admin.create({ email: "root@example.com", passwordHash: "x", role: "admin" });
  adminToken = jwt.sign({ typ: "admin", role: "admin", email: root.email }, process.env.ADMIN_JWT_SECRET!, { subject: String(root._id) });
  const { Course } = await import("../src/models/Course.js");
  const { CourseBatch } = await import("../src/models/CourseBatch.js");
  const { Enrollment } = await import("../src/models/Enrollment.js");
  const course = await Course.create({ title: "Maths", slug: "maths", description: "d", detailDescription: "d", track: "maths", bookDemoEnabled: true, pricePaise: 900 });
  const batch = await CourseBatch.create({ course: course._id, code: "A", startsAt: new Date(Date.now() - 864e5), endsAt: new Date(Date.now() + 864e6) });
  batchId = batch._id.toString();
  // Teachers schedule classes only for courses they are on the faculty of.
  const { CourseTeacher } = await import("../src/models/CourseTeacher.js");
  const priya = await Teacher.findOne({ name: "Priya Ma'am" }).lean();
  await CourseTeacher.create({ course: course._id, teacher: priya!._id, subjectLabel: "Maths" });
  for (const s of [asha, ravi]) {
    await Enrollment.create({ user: s.id, batch: batch._id, source: "admin", purchasedAt: new Date() });
  }
});

after(async () => {
  server.close();
  await (await import("mongoose")).default.disconnect();
  await mongo.stop();
});

test("only a teacher can open the studio; a teacher can schedule a class", async () => {
  assert.equal((await call("GET", "/api/teach/me")).status, 401);
  assert.equal((await call("GET", "/api/teach/me", asha.token)).status, 403);
  const made = await call("POST", "/api/teach/sessions", teacher.token, {
    batchId, title: "Factors", subject: "Maths", startsAt: new Date(Date.now() + 5 * 60_000).toISOString(), durationMinutes: 60,
  });
  assert.equal(made.status, 201);
  sessionId = made.body.id;
});

test("enrolled learners wait in the lobby; others are refused", async () => {
  assert.equal((await call("POST", `/api/live/sessions/${sessionId}/join`, outsider.token)).status, 403);
  const j = await call("POST", `/api/live/sessions/${sessionId}/join`, asha.token);
  assert.equal(j.body.phase, "lobby");
  assert.equal(j.body.connection, null);
  assert.equal((await call("POST", `/api/live/sessions/${sessionId}/messages`, asha.token, { text: "hi" })).status, 409);
  const s = await call("GET", `/api/live/status?ids=${sessionId}`, outsider.token);
  assert.deepEqual(s.body.statuses, {});
});

test("another teacher cannot take over; starting early makes the class joinable", async () => {
  assert.equal((await call("POST", `/api/teach/sessions/${sessionId}/start`, otherTeacher.token)).status, 403);
  const started = await call("POST", `/api/teach/sessions/${sessionId}/start`, teacher.token);
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const j = await call("POST", `/api/live/sessions/${sessionId}/join`, asha.token);
  assert.equal(j.body.phase, "live");
  const grant = JSON.parse(Buffer.from(j.body.connection.token.split(".")[1], "base64url").toString()).video;
  assert.equal(grant.canPublish, false);
  assert.equal(grant.canPublishData, false);
});

test("chat blocks contact details and respects the teacher's pause", async () => {
  const send = (text: string, t = asha.token) => call("POST", `/api/live/sessions/${sessionId}/messages`, t, { text });
  assert.equal((await send("The answer is 12")).status, 201);
  assert.equal((await send("call me 98765 43210")).status, 400);
  assert.equal((await send("see www.example.com")).status, 400);
  assert.equal((await call("PATCH", `/api/teach/sessions/${sessionId}/settings`, teacher.token, { chatEnabled: false })).status, 200);
  assert.equal((await send("hello?")).status, 403);
  await call("PATCH", `/api/teach/sessions/${sessionId}/settings`, teacher.token, { chatEnabled: true });
  const st = await call("GET", `/api/live/sessions/${sessionId}/state`, ravi.token);
  assert.deepEqual(st.body.messages.map((m: Json) => m.text), ["The answer is 12"]);
});

test("hand raise reaches the teacher; a disconnected learner cannot be given the mic", async () => {
  const r = await call("POST", `/api/live/sessions/${sessionId}/hand`, asha.token, { raised: true });
  assert.equal(r.body.status, "raised");
  const st = await call("GET", `/api/teach/sessions/${sessionId}/state`, teacher.token);
  assert.deepEqual(st.body.hands, [{ userId: asha.id, name: "Asha", status: "raised" }]);
  assert.equal((await call("POST", `/api/teach/sessions/${sessionId}/hands/${asha.id}`, teacher.token, { action: "approve" })).status, 409);
  assert.equal((await call("POST", `/api/teach/sessions/${sessionId}/hands/${asha.id}`, asha.token, { action: "approve" })).status, 403);
  assert.equal((await call("POST", `/api/live/sessions/${sessionId}/hand`, asha.token, { raised: false })).body.status, "lowered");
});

test("poll: hidden answer, one attempt, fastest-first ranking", async () => {
  const p = await call("POST", `/api/teach/sessions/${sessionId}/polls`, teacher.token, {
    question: "2+2?", options: ["3", "4"], correctIndex: 1, durationSec: 60,
  });
  const path = `/api/live/sessions/${sessionId}/polls/${p.body.poll.id}`;
  assert.ok(!JSON.stringify((await call("GET", `/api/live/sessions/${sessionId}/state`, asha.token)).body).includes("correct"));
  assert.equal((await call("POST", `${path}/answer`, ravi.token, { optionIndex: 1 })).status, 201);
  assert.equal((await call("POST", `${path}/answer`, asha.token, { optionIndex: 1 })).status, 201);
  assert.equal((await call("POST", `${path}/answer`, asha.token, { optionIndex: 0 })).status, 409);
  assert.equal((await call("GET", `${path}/result`, asha.token)).status, 409);
  assert.equal((await call("GET", `/api/live/sessions/${sessionId}/leaderboard`, asha.token)).body.me, null);
  await call("POST", `/api/teach/sessions/${sessionId}/polls/${p.body.poll.id}/close`, teacher.token);
  await new Promise((r) => setTimeout(r, 1700));
  const res = await call("GET", `${path}/result`, asha.token);
  assert.equal(res.body.correctIndex, 1);
  assert.deepEqual(res.body.fastest.map((f: Json) => f.name), ["Ravi", "Asha"]);
  assert.equal(res.body.me.rank, 2);
  const lb = await call("GET", `/api/live/sessions/${sessionId}/leaderboard`, asha.token);
  assert.equal(lb.body.me.rank, 2);
});

test("a removed learner cannot rejoin", async () => {
  await call("POST", `/api/live/sessions/${sessionId}/join`, ravi.token);
  assert.equal((await call("POST", `/api/teach/sessions/${sessionId}/participants/${ravi.id}/remove`, teacher.token)).status, 200);
  assert.equal((await call("POST", `/api/live/sessions/${sessionId}/join`, ravi.token)).status, 403);
});

test("ending, materials, rating and progress", async () => {
  assert.equal((await call("POST", `/api/teach/sessions/${sessionId}/end`, teacher.token)).status, 200);
  assert.equal((await call("POST", `/api/live/sessions/${sessionId}/join`, asha.token)).body.phase, "ended");
  assert.equal((await call("POST", `/api/teach/sessions/${sessionId}/start`, teacher.token)).status, 409);
  assert.equal((await call("PUT", `/api/teach/sessions/${sessionId}/materials`, teacher.token, { recordingUrl: "javascript:alert(1)", attachments: [] })).status, 400);
  assert.equal((await call("PUT", `/api/teach/sessions/${sessionId}/materials`, teacher.token, { recordingUrl: "https://cdn.example.com/a.mp4", attachments: [{ title: "Notes", url: "https://cdn.example.com/a.pdf" }] })).status, 200);
  assert.equal((await call("POST", `/api/live/sessions/${sessionId}/rating`, asha.token, { stars: 5 })).status, 200);
  const s = (await call("GET", `/api/live/status?ids=${sessionId}`, asha.token)).body.statuses[sessionId];
  assert.equal(s.phase, "ended");
  assert.equal(s.rating, 5);
  assert.equal(s.attachments.length, 1);
  // The class was scheduled for later today, so it only counts once its start time has passed.
  const { ClassSession } = await import("../src/models/ClassSession.js");
  await ClassSession.updateOne({ _id: sessionId }, { $set: { startsAt: new Date(Date.now() - 1000) } });
  const pr = (await call("GET", "/api/live/progress", asha.token)).body;
  assert.equal(pr.classesHeld, 1);
  assert.equal(pr.classesAttended, 1);
  assert.equal(pr.pollsCorrect, 1);
});

test("paying before signing up still gives access after the first login", async () => {
  const phone = "+919000000009";
  const { BookDemoEnrollment } = await import("../src/models/BookDemoEnrollment.js");
  const { CourseBatch } = await import("../src/models/CourseBatch.js");
  const batch = await CourseBatch.findById(batchId).lean();
  await BookDemoEnrollment.create({ phoneE164: phone, course: batch!.course, batch: batchId, grade: 3, amountPaise: 900, status: "payment_pending", razorpayOrderId: "order_1" });

  const raw = JSON.stringify({ event: "payment.captured", payload: { payment: { entity: { order_id: "order_1", id: "pay_1", status: "captured" } } } });
  const hook = await fetch(`${base}/api/payments/razorpay/webhook`, {
    method: "POST", body: raw,
    headers: { "content-type": "application/json", "x-razorpay-signature": createHmac("sha256", WEBHOOK_SECRET).update(raw).digest("hex") },
  });
  assert.equal(hook.status, 200);

  // Anyone can request a booking OTP for any number; it must not undo the payment.
  await call("POST", "/api/book-demo/send-otp", undefined, { phone, courseSlug: "maths", batchId, grade: 3 });
  assert.equal(await BookDemoEnrollment.countDocuments({ phoneE164: phone, status: "paid" }), 1);

  await call("POST", "/api/auth/send-otp", undefined, { phone });
  const login = await call("POST", "/api/auth/verify-otp", undefined, { phone, code: otps.get(phone) });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const dash = await call("GET", "/api/me/dashboard", login.body.token);
  assert.equal(dash.body.hasPurchases, true);
});

test("a class can be changed or cancelled only before it starts, and only by its host", async () => {
  const details = { title: "Shapes", subject: "Maths", startsAt: new Date(Date.now() + 864e5).toISOString(), durationMinutes: 30 };
  const { body } = await call("POST", "/api/teach/sessions", teacher.token, { batchId, ...details });
  const path = `/api/teach/sessions/${body.id}`;
  assert.equal((await call("PATCH", path, otherTeacher.token, details)).status, 403);
  assert.equal((await call("DELETE", path, otherTeacher.token)).status, 403);
  assert.equal((await call("PATCH", path, teacher.token, { ...details, title: "Solid shapes" })).status, 200);
  const list = await call("GET", "/api/teach/sessions", teacher.token);
  assert.equal(list.body.sessions.find((s: Json) => s.id === body.id).title, "Solid shapes");
  assert.equal((await call("DELETE", path, teacher.token)).status, 200);
  assert.equal((await call("GET", `${path}/state`, teacher.token)).status, 404);
  // `sessionId` is the class the earlier tests ran and ended.
  assert.equal((await call("DELETE", `/api/teach/sessions/${sessionId}`, teacher.token)).status, 409);
});

test("the class report lists attendance for the whole batch", async () => {
  const path = `/api/teach/sessions/${sessionId}/report`;
  assert.equal((await call("GET", path, asha.token)).status, 403);
  const { status, body } = await call("GET", path, teacher.token);
  assert.equal(status, 200);
  assert.equal(body.attended, body.students.filter((s: Json) => s.attended).length);
  assert.ok(body.attended > 0);
  const names = new Map(body.students.map((s: Json) => [s.userId, s.name]));
  assert.equal(names.get(asha.id), "Asha");
  assert.equal(names.get(ravi.id), "Ravi");
  assert.ok(!body.students.some((r: Json) => r.userId === outsider.id));
});

test("studio access follows the teacher's mobile number in the admin panel", async () => {
  const fresh = await account("9000000021", "");
  const me = () => call("GET", "/api/teach/me", fresh.token);
  assert.equal((await me()).status, 403);

  assert.equal((await call("POST", "/api/admin/teachers", teacher.token, { name: "X", phone: "9000000021" })).status, 401);
  const added = await call("POST", "/api/admin/teachers", adminToken, { name: "New Sir", phone: "9000000021" });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  assert.equal((await me()).body.name, "New Sir");
  assert.equal((await call("POST", "/api/admin/teachers", adminToken, { name: "Copy", phone: "9000000021" })).status, 409);
  // Several teachers without a number must not collide on the unique index.
  for (const name of ["No phone 1", "No phone 2"]) {
    assert.equal((await call("POST", "/api/admin/teachers", adminToken, { name, phone: "" })).status, 201);
  }
  const list = await call("GET", "/api/admin/teachers?search=New%20Sir", adminToken);
  assert.equal(list.body.items[0].phone, "9000000021");
  assert.ok(!JSON.stringify((await call("GET", "/api/teachers")).body).includes("9000000021"), "numbers must stay private");

  const path = `/api/admin/teachers/${added.body.id}`;
  assert.equal((await call("PATCH", path, adminToken, { isActive: false })).status, 200);
  assert.equal((await me()).status, 403);
  assert.equal((await call("PATCH", path, adminToken, { isActive: true })).status, 200);
  assert.equal((await me()).status, 200);
  assert.equal((await call("PATCH", path, adminToken, { phone: "" })).status, 200);
  assert.equal((await me()).status, 403);
});

test("the timetable decides who hosts, and admins see the result", async () => {
  const { Teacher } = await import("../src/models/Teacher.js");
  const other = await Teacher.findOne({ name: "Other Sir" }).lean();
  const details = { title: "Reassigned", subject: "Maths", startsAt: new Date().toISOString(), durationMinutes: 30 };
  const sessionsPath = `/api/admin/batches/${batchId}/sessions`;
  const { body } = await call("POST", sessionsPath, adminToken, { ...details, teacher: String(other!._id) });
  assert.equal((await call("POST", `/api/teach/sessions/${body.id}/start`, teacher.token)).status, 403);
  const mine = await call("GET", "/api/teach/sessions", teacher.token);
  assert.ok(!mine.body.sessions.some((s: Json) => s.id === body.id));
  assert.equal((await call("POST", `/api/teach/sessions/${body.id}/start`, otherTeacher.token)).status, 200);
  const rows = (await call("GET", `${sessionsPath}?limit=100`, adminToken)).body.items;
  assert.equal(rows.find((s: Json) => s.id === body.id).phase, "live");
  assert.equal((await call("POST", `/api/teach/sessions/${body.id}/end`, otherTeacher.token)).status, 200);

  // `sessionId` is the class the earlier tests ran.
  const ended = rows.find((s: Json) => s.id === sessionId);
  assert.deepEqual([ended.phase, ended.heldInStudio], ["ended", true]);
  const report = await call("GET", `/api/admin/sessions/${sessionId}/report`, adminToken);
  assert.ok(report.body.attended > 0);
  assert.equal((await call("GET", `/api/admin/sessions/${sessionId}/report`, teacher.token)).status, 401);
});

test("admins see and moderate any class", async () => {
  const { LiveMessage } = await import("../src/live/models.js");
  const root = `/api/admin/live`;
  const from = new Date(Date.now() - 864e5).toISOString(), to = new Date(Date.now() + 864e5).toISOString();
  assert.equal((await call("GET", `${root}/sessions?from=${from}&to=${to}`, teacher.token)).status, 401);
  const list = await call("GET", `${root}/sessions?from=${from}&to=${to}&limit=100`, adminToken);
  const row = list.body.items.find((s: Json) => s.id === sessionId);
  assert.ok(row.joined > 0 && row.messages > 0 && row.polls > 0, JSON.stringify(row));

  const detail = await call("GET", `${root}/sessions/${sessionId}`, adminToken);
  assert.equal(detail.status, 200);
  assert.ok(detail.body.leaderboard.length > 0);
  assert.equal(detail.body.polls[0].counts.reduce((a: number, b: number) => a + b, 0), 2);
  const message = detail.body.messages.find((m: Json) => !m.deleted);
  assert.equal((await call("DELETE", `${root}/sessions/${sessionId}/messages/${message.id}`, adminToken)).status, 200);
  assert.ok((await LiveMessage.findById(message.id).lean())!.deletedAt);
  // The class is over, so live controls are refused.
  assert.equal((await call("POST", `${root}/sessions/${sessionId}/end`, adminToken)).status, 409);

  // An admin can stop a class that is running.
  const { body } = await call("POST", "/api/teach/sessions", teacher.token, { batchId, title: "Admin stop", subject: "Maths", startsAt: new Date().toISOString(), durationMinutes: 30 });
  await call("POST", `/api/teach/sessions/${body.id}/start`, teacher.token);
  assert.equal((await call("PATCH", `${root}/sessions/${body.id}/settings`, adminToken, { chatEnabled: false })).status, 200);
  assert.equal((await call("POST", `${root}/sessions/${body.id}/participants/${asha.id}/remove`, adminToken)).status, 200);
  assert.equal((await call("POST", `/api/live/sessions/${body.id}/join`, asha.token)).status, 403);
  assert.equal((await call("POST", `${root}/sessions/${body.id}/participants/${asha.id}/allow`, adminToken)).status, 200);
  assert.equal((await call("POST", `/api/live/sessions/${body.id}/join`, asha.token)).status, 200);
  assert.equal((await call("POST", `${root}/sessions/${body.id}/end`, adminToken)).status, 200);
  assert.equal((await call("POST", `/api/live/sessions/${body.id}/join`, asha.token)).body.phase, "ended");
});

test("batch leaderboard is for enrolled learners", async () => {
  const path = `/api/live/batches/${batchId}/leaderboard?days=7`;
  assert.equal((await call("GET", path, outsider.token)).status, 403);
  const { body } = await call("GET", path, asha.token);
  assert.equal(body.top[0].rank, 1);
  assert.equal(body.me.userId, asha.id);
});

test("doubts go to teachers and the answer comes back to the child only", async () => {
  const ask = { batchId, subject: "Maths", text: "Why is 1 not prime?" };
  assert.equal((await call("POST", "/api/support/doubts", outsider.token, ask)).status, 403);
  const made = await call("POST", "/api/support/doubts", asha.token, ask);
  assert.equal(made.status, 201);
  assert.equal((await call("GET", "/api/teach/doubts", asha.token)).status, 403);
  const queue = await call("GET", "/api/teach/doubts", teacher.token);
  assert.equal(queue.body.doubts[0].student, "Asha");
  assert.ok(!JSON.stringify(queue.body).includes("9000000001"), "no phone numbers for teachers");
  assert.equal((await call("POST", `/api/teach/doubts/${made.body.doubt.id}/answer`, teacher.token, { answer: "It has one factor." })).status, 200);
  const mine = (await call("GET", "/api/support/doubts", asha.token)).body.doubts;
  assert.equal(mine[0].answer, "It has one factor.");
  assert.equal((await call("GET", "/api/support/doubts", ravi.token)).body.doubts.length, 0);
  assert.equal((await call("GET", "/api/teach/doubts", teacher.token)).body.doubts.length, 0);
});

test("notices reach the right batch", async () => {
  const send = (title: string, b: string | null) => call("POST", "/api/admin/support/notices", adminToken, { title, body: "Hello", batchId: b });
  assert.equal((await send("All", null)).status, 201);
  assert.equal((await send("Batch", batchId)).status, 201);
  const titles = async (t: string) => (await call("GET", "/api/support/notices", t)).body.notices.map((n: Json) => n.title).sort();
  assert.deepEqual(await titles(asha.token), ["All", "Batch"]);
  assert.deepEqual(await titles(outsider.token), ["All"]);
  const audiences = (await call("GET", "/api/admin/support/notices", adminToken)).body.items.map((n: Json) => n.audience);
  assert.deepEqual(audiences.sort(), ["Everyone", "Maths · A"]);
});

test("a meeting slot is booked once and its link stays private", async () => {
  const made = await call("POST", "/api/admin/support/meetings", adminToken, {
    batchId, teacherName: "Priya Ma'am", startsAt: new Date(Date.now() + 864e5).toISOString(), durationMinutes: 15, count: 2, meetUrl: "https://meet.example.com/abc",
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const slots = async (t: string) => (await call("GET", "/api/support/meetings", t)).body.meetings as Json[];
  const [first, second] = await slots(asha.token);
  assert.equal(first!.meetUrl, "");
  assert.equal((await call("POST", `/api/support/meetings/${first!.id}/book`, outsider.token)).status, 403);
  const both = await Promise.all([asha, ravi].map((u) => call("POST", `/api/support/meetings/${first!.id}/book`, u.token)));
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  const winner = both[0]!.status === 200 ? asha : ravi;
  assert.equal((await call("POST", `/api/support/meetings/${second!.id}/book`, winner.token)).status, 409);
  assert.equal((await slots(winner.token)).find((m) => m.mine)!.meetUrl, "https://meet.example.com/abc");
  assert.equal((await call("POST", `/api/support/meetings/${first!.id}/cancel`, winner.token)).status, 200);
});

test("admins manage a student's access; deleting an account removes only that child", async () => {
  const added = await call("POST", "/api/admin/students", adminToken, { name: "Meera", phone: "9000000031", grade: 4 });
  assert.equal(added.status, 201);
  assert.equal((await call("POST", "/api/admin/students", adminToken, { name: "Again", phone: "9000000031", grade: 4 })).status, 409);
  const jwt = (await import("jsonwebtoken")).default;
  const token = jwt.sign({ sub: added.body.id }, process.env.JWT_SECRET!);
  const path = `/api/admin/students/${added.body.id}`;
  const has = async () => (await call("GET", "/api/me/dashboard", token)).body.hasPurchases;
  assert.equal((await call("PUT", `${path}/enrollments`, adminToken, { batchId, active: true })).status, 200);
  assert.equal(await has(), true);
  assert.equal((await call("PUT", `${path}/enrollments`, adminToken, { batchId, active: false })).status, 200);
  assert.equal(await has(), false);
  assert.equal((await call("PATCH", path, adminToken, { name: "Meera S", grade: 5 })).status, 200);
  const found = await call("GET", "/api/admin/students?search=9000000031", adminToken);
  assert.equal(found.body.items[0].name, "Meera S");

  const feedback = { name: "X", mobileNumber: "9000000001", rating: 5 };
  await call("POST", "/api/feedback", asha.token, feedback);
  await call("POST", "/api/feedback", token, feedback);
  const { Feedback } = await import("../src/models/Feedback.js");
  const { LivePollAnswer } = await import("../src/live/models.js");
  const answersBefore = await LivePollAnswer.countDocuments();
  assert.equal(await Feedback.countDocuments(), 2);
  assert.equal((await call("DELETE", "/api/users/me", token)).status, 200);
  assert.equal((await call("GET", "/api/users/me", token)).status, 404);
  assert.equal(await Feedback.countDocuments(), 1);
  assert.equal(await LivePollAnswer.countDocuments(), answersBefore);
  assert.equal((await call("GET", "/api/users/me", asha.token)).status, 200);
});

test("an admin can delete a student", async () => {
  const { body } = await call("POST", "/api/admin/students", adminToken, { name: "Temp", phone: "9000000032", grade: 2 });
  assert.equal((await call("DELETE", `/api/admin/students/${body.id}`, adminToken)).status, 200);
  assert.equal((await call("GET", `/api/admin/students/${body.id}`, adminToken)).status, 404);
});
