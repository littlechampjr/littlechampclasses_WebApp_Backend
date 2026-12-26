/**
 * Report card, learning streak and Fun Zone, over HTTP with a throwaway MongoDB.
 * npm test
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { MongoMemoryServer } from "mongodb-memory-server";

let mongo: MongoMemoryServer;
let base = "";
let server: import("node:http").Server;

type Json = Record<string, any>;
async function call(method: string, path: string, token?: string, body?: unknown): Promise<{ status: number; body: Json }> {
  const res = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Json };
}

async function account(phone: string, childName: string, childGrade = 3) {
  const { User } = await import("../src/models/User.js");
  const jwt = (await import("jsonwebtoken")).default;
  const u = await User.create({ phoneE164: `+91${phone}`, childName, childGrade, profileComplete: true });
  return { id: u._id.toString(), oid: u._id, token: jwt.sign({ sub: u._id.toString() }, process.env.JWT_SECRET!) };
}

let asha: Awaited<ReturnType<typeof account>>;
let ravi: typeof asha;
let outsider: typeof asha;
let batchId = "";
let otherBatchId = "";
let adminToken = "";

const ymd = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(d);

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
    REVIEW_LOGIN: "9199999999:482915",
  });
  const app = (await import("../src/index.js")).default;
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await (await import("../src/db.js")).connectDb();
  const { LearningDay } = await import("../src/learn/models.js");
  await LearningDay.init();

  asha = await account("9100000001", "Asha");
  ravi = await account("9100000002", "Ravi");
  outsider = await account("9100000003", "Outsider", 5);

  const { Admin } = await import("../src/models/Admin.js");
  const jwt = (await import("jsonwebtoken")).default;
  const root = await Admin.create({ email: "root@example.com", passwordHash: "x", role: "admin" });
  adminToken = jwt.sign({ typ: "admin", role: "admin", email: root.email }, process.env.ADMIN_JWT_SECRET!, { subject: String(root._id) });

  const { Course } = await import("../src/models/Course.js");
  const { CourseBatch } = await import("../src/models/CourseBatch.js");
  const { Enrollment } = await import("../src/models/Enrollment.js");
  const { ClassSession } = await import("../src/models/ClassSession.js");
  const live = await import("../src/live/models.js");
  const course = await Course.create({ title: "Maths", slug: "maths", description: "d", detailDescription: "d", track: "maths", bookDemoEnabled: true, pricePaise: 900 });
  const window = { startsAt: new Date(Date.now() - 864e5), endsAt: new Date(Date.now() + 864e6) };
  const batch = await CourseBatch.create({ course: course._id, code: "A", ...window });
  const other = await CourseBatch.create({ course: course._id, code: "B", ...window });
  batchId = String(batch._id);
  otherBatchId = String(other._id);
  for (const s of [asha, ravi]) await Enrollment.create({ user: s.id, batch: batch._id, source: "admin", purchasedAt: new Date() });

  // Two classes held a few minutes ago (same week): Asha came to Maths only.
  const [maths, science] = await ClassSession.create([
    { batch: batch._id, startsAt: new Date(Date.now() - 3 * 60_000), durationMinutes: 45, subject: "Maths", title: "Factors" },
    { batch: batch._id, startsAt: new Date(Date.now() - 2 * 60_000), durationMinutes: 45, subject: "Science", title: "Plants" },
  ]);
  // One class later this week has not happened, so it does not count as held.
  await ClassSession.create({ batch: batch._id, startsAt: new Date(Date.now() + 864e5 * 30), durationMinutes: 45, subject: "Maths", title: "Later" });
  for (const s of [maths!, science!]) await live.LiveClass.create({ session: s._id, status: "ended", startedAt: s.startsAt, endedAt: new Date() });
  await live.LiveAttendance.create([
    { session: maths!._id, user: asha.oid, firstJoinedAt: new Date(), lastSeenAt: new Date(), secondsPresent: 30 * 60 },
    { session: maths!._id, user: ravi.oid, firstJoinedAt: new Date(), lastSeenAt: new Date(), secondsPresent: 10 * 60 },
    { session: science!._id, user: ravi.oid, firstJoinedAt: new Date(), lastSeenAt: new Date(), secondsPresent: 10 * 60 },
  ]);
  const poll = await live.LivePoll.create({
    session: maths!._id, question: "2+2", options: ["3", "4"], correctIndex: 1, durationSec: 30, startedAt: new Date(), endsAt: new Date(),
  });
  await live.LivePollAnswer.create([
    { session: maths!._id, poll: poll._id, user: asha.oid, name: "Asha", optionIndex: 1, correct: true, timeMs: 900 },
    { session: maths!._id, poll: poll._id, user: ravi.oid, name: "Ravi", optionIndex: 0, correct: false, timeMs: 1200 },
  ]);
  await live.LiveMessage.create({ session: maths!._id, user: asha.oid, name: "Asha", role: "student", text: "I know!" });
  await live.LiveHand.create({ session: maths!._id, user: asha.oid, name: "Asha", status: "lowered", raisedAt: new Date(), stageCount: 2 });
});

after(async () => {
  server.close();
  await (await import("mongoose")).default.disconnect();
  await mongo.stop();
});

test("the weekly report card adds up classes, quizzes, time and taking part", async () => {
  const r = await call("GET", `/api/learn/report-card?batchId=${batchId}`, asha.token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const c = r.body;
  assert.equal(c.batch.batchId, batchId);
  assert.deepEqual([c.attendance.attended, c.attendance.held, c.attendance.presentPct], [1, 2, 50]);
  // 3 of 4 seats were filled (2 children x 2 classes).
  assert.equal(c.attendance.classPresentPct, 75);
  assert.deepEqual(
    c.attendance.bySubject.map((s: Json) => [s.subject, s.attended, s.held]),
    [["Maths", 1, 1], ["Science", 0, 1]],
  );
  assert.deepEqual([c.quizzes.asked, c.quizzes.answered, c.quizzes.correct, c.quizzes.accuracyPct], [1, 1, 1, 100]);
  assert.equal(c.quizzes.classAccuracyPct, 50);
  assert.deepEqual(c.engagement, { chatMessages: 1, handsRaised: 1, cameOnStage: 2 });
  assert.equal(c.learningTime.totalMinutes, 30);
  assert.equal(c.learningTime.byDay.length, 7);
  assert.equal(c.learningTime.byDay.find((d: Json) => d.ymd === ymd(new Date())).minutes, 30);
});

test("a report card is only for the child's own batches and past weeks", async () => {
  assert.equal((await call("GET", `/api/learn/report-card?batchId=${otherBatchId}`, asha.token)).status, 404);
  assert.equal((await call("GET", "/api/learn/report-card", outsider.token)).status, 404);
  assert.equal((await call("GET", "/api/learn/report-card?weekOffset=1", asha.token)).status, 400);
  assert.equal((await call("GET", "/api/learn/report-card")).status, 401);
  const lastWeek = await call("GET", "/api/learn/report-card?weekOffset=-1", asha.token);
  assert.equal(lastWeek.status, 200);
  assert.equal(lastWeek.body.attendance.held, 0);
});

test("watching videos counts towards the streak and the report card", async () => {
  const before = await call("GET", "/api/learn/streak", ravi.token);
  // Ravi was in class for 20 minutes today.
  assert.equal(before.body.activeToday, true);

  const { LearningDay } = await import("../src/learn/models.js");
  const yesterday = ymd(new Date(Date.now() - 864e5));
  const twoDaysAgo = ymd(new Date(Date.now() - 2 * 864e5));
  await LearningDay.create([
    { user: asha.oid, ymd: yesterday, videoSeconds: 600 },
    { user: asha.oid, ymd: twoDaysAgo, videoSeconds: 60 }, // too short to count
  ]);
  assert.equal((await call("POST", "/api/learn/activity", asha.token, { seconds: 500 })).status, 400);
  for (let i = 0; i < 3; i++) assert.equal((await call("POST", "/api/learn/activity", asha.token, { seconds: 60 })).status, 200);
  const today = await LearningDay.findOne({ user: asha.oid, ymd: ymd(new Date()) }).lean();
  assert.equal(today?.videoSeconds, 180);

  const s = await call("GET", "/api/learn/streak", asha.token);
  assert.equal(s.status, 200);
  assert.equal(s.body.activeToday, true);
  assert.equal(s.body.current, 2);
  assert.equal(s.body.week.length, 7);

  const fresh = await call("GET", "/api/learn/streak", outsider.token);
  assert.deepEqual([fresh.body.current, fresh.body.best, fresh.body.activeToday], [0, 0, false]);
});

test("the admin panel manages Fun Zone videos, shown by class and publish time", async () => {
  const video = (over: Json) => ({ kind: "bite", title: "Why is the sky blue?", subject: "Science", videoUrl: "https://cdn.example.com/a.mp4", ...over });
  assert.equal((await call("POST", "/api/admin/learn/fun-videos", undefined, video({}))).status, 401);
  assert.equal((await call("POST", "/api/admin/learn/fun-videos", adminToken, video({ videoUrl: "javascript:alert(1)" }))).status, 400);
  const forAll = await call("POST", "/api/admin/learn/fun-videos", adminToken, video({}));
  assert.equal(forAll.status, 201, JSON.stringify(forAll.body));
  await call("POST", "/api/admin/learn/fun-videos", adminToken, video({ title: "Class 5 only", grades: [5] }));
  await call("POST", "/api/admin/learn/fun-videos", adminToken, video({ title: "Next week", publishAt: new Date(Date.now() + 7 * 864e5).toISOString() }));
  await call("POST", "/api/admin/learn/fun-videos", adminToken, video({ kind: "wonder", title: "How do bees talk?" }));

  const z = await call("GET", "/api/learn/fun-zone", asha.token);
  assert.equal(z.status, 200, JSON.stringify(z.body));
  assert.deepEqual(z.body.bites.map((b: Json) => b.title), ["Why is the sky blue?"]);
  assert.equal(z.body.wonderOfTheDay.title, "How do bees talk?");
  const five = await call("GET", "/api/learn/videos?kind=bite", outsider.token);
  assert.deepEqual(five.body.videos.map((b: Json) => b.title).sort(), ["Class 5 only", "Why is the sky blue?"]);

  const id = forAll.body.video.id;
  assert.equal((await call("PATCH", `/api/admin/learn/fun-videos/${id}`, adminToken, { isActive: false })).status, 200);
  assert.equal((await call("GET", "/api/learn/fun-zone", asha.token)).body.bites.length, 0);
  await call("POST", "/api/learn/activity", asha.token, { seconds: 30, funVideoId: id, started: true });
  const list = await call("GET", "/api/admin/learn/fun-videos?kind=bite", adminToken);
  assert.equal(list.body.items.find((v: Json) => v.id === id).views, 1);
  assert.equal((await call("DELETE", `/api/admin/learn/fun-videos/${id}`, adminToken)).status, 200);
});

test("daily challenges open on their day and stay out of the Tests list", async () => {
  const challenge = (slug: string, dailyOn: string) => ({
    slug, title: `Challenge ${slug}`, kind: "daily", subject: "Maths", dailyOn, durationMins: 5, totalMarks: 1,
    questions: [{ publicId: "q1", sectionId: "s1", type: "single", text: "1+1?", options: [{ id: "a", text: "2" }, { id: "b", text: "3" }], correctOptionId: "a", marks: 1 }],
  });
  const today = ymd(new Date());
  const tomorrow = ymd(new Date(Date.now() + 864e5));
  const made = await call("POST", "/api/admin/tests", adminToken, challenge("today", today));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const later = await call("POST", "/api/admin/tests", adminToken, challenge("tomorrow", tomorrow));
  assert.equal(later.status, 201);

  const tests = await call("GET", "/api/tests", asha.token);
  assert.equal(tests.body.tests.length, 0);
  const daily = await call("GET", "/api/admin/tests?kind=daily", adminToken);
  assert.equal(daily.body.items.length, 2);
  assert.equal(daily.body.total, 2);
  const upcoming = await call("GET", `/api/admin/tests?kind=daily&when=upcoming&dailyFrom=${tomorrow}`, adminToken);
  assert.deepEqual(upcoming.body.items.map((t: Json) => t.dailyOn), [tomorrow]);

  const z = await call("GET", "/api/learn/fun-zone", asha.token);
  assert.equal(z.body.todayChallenge.title, "Challenge today");
  assert.equal(z.body.todayChallenge.done, false);
  assert.equal(z.body.challenges.length, 1);

  const laterId = String(later.body.test?.id ?? later.body.id ?? later.body.test?._id);
  assert.equal((await call("POST", `/api/tests/${laterId}/attempts`, asha.token)).status, 403);

  const todayId = z.body.todayChallenge.id;
  const attempt = await call("POST", `/api/tests/${todayId}/attempts`, asha.token);
  assert.equal(attempt.status, 201, JSON.stringify(attempt.body));
  const done = await call("POST", `/api/tests/attempts/${attempt.body.attempt.id}/submit`, asha.token, {
    answers: [{ questionId: "q1", selectedOptionId: "a", timeSpentSec: 4 }],
  });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const after = await call("GET", "/api/learn/fun-zone", asha.token);
  assert.equal(after.body.todayChallenge.done, true);
  assert.equal(after.body.todayChallenge.bestAccuracyPct, 100);
});

test("support can open a student's report card from the admin panel", async () => {
  const r = await call("GET", `/api/admin/learn/students/${asha.id}/report-card`, adminToken);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.attendance.attended, 1);
  assert.equal(typeof r.body.streak.current, "number");
  assert.equal((await call("GET", `/api/admin/learn/students/${asha.id}/report-card`, asha.token)).status, 401);
});

test("the recordings library lists past classes with a video or notes, for the child's batches only", async () => {
  const live = await import("../src/live/models.js");
  const { ClassSession } = await import("../src/models/ClassSession.js");
  const maths = await ClassSession.findOne({ title: "Factors" }).lean();
  await live.LiveClass.updateOne({ session: maths!._id }, { $set: { recordingUrl: "https://cdn.example.com/factors.mp4", attachments: [{ title: "Notes", url: "https://cdn.example.com/n.pdf" }] } });
  const r = await call("GET", "/api/learn/recordings", asha.token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.classes.map((c: Json) => c.title), ["Factors"]);
  assert.equal(r.body.classes[0].recordingUrl, "https://cdn.example.com/factors.mp4");
  assert.deepEqual(r.body.subjects, ["Maths"]);
  assert.equal((await call("GET", "/api/learn/recordings?subject=Science", asha.token)).body.classes.length, 0);
  assert.equal((await call("GET", `/api/learn/recordings?batchId=${otherBatchId}`, asha.token)).status, 404);
  assert.equal((await call("GET", "/api/learn/recordings", outsider.token)).body.classes.length, 0);
});

test("only the store reviewer's number logs in with the fixed review code", async () => {
  assert.equal((await call("POST", "/api/auth/send-otp", undefined, { phone: "9199999999" })).status, 200);
  const ok = await call("POST", "/api/auth/verify-otp", undefined, { phone: "9199999999", code: "482915" });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.ok(ok.body.token);
  assert.equal((await call("POST", "/api/auth/send-otp", undefined, { phone: "9100000009" })).status, 200);
  assert.notEqual((await call("POST", "/api/auth/verify-otp", undefined, { phone: "9100000009", code: "482915" })).status, 200);
});

test("deleting an account also deletes its learning time", async () => {
  const { LearningDay } = await import("../src/learn/models.js");
  assert.ok((await LearningDay.countDocuments({ user: asha.oid })) > 0);
  assert.equal((await call("DELETE", "/api/users/me", asha.token)).status, 200);
  assert.equal(await LearningDay.countDocuments({ user: asha.oid }), 0);
});
