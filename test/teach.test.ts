/**
 * Teacher panel scoping over HTTP with a throwaway MongoDB: each teacher sees and changes only
 * their own courses, batches, classes, homework and tests. Does not need LiveKit.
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

async function account(phone: string, childName: string) {
  const { User } = await import("../src/models/User.js");
  const jwt = (await import("jsonwebtoken")).default;
  const u = await User.create({ phoneE164: `+91${phone}`, childName, childGrade: 4, profileComplete: true });
  return { id: u._id.toString(), token: jwt.sign({ sub: u._id.toString() }, process.env.JWT_SECRET!) };
}

type Acc = Awaited<ReturnType<typeof account>>;
let a: Acc, b: Acc, s1: Acc, s2: Acc, s3: Acc;
const ids: Record<string, string> = {};

before(async () => {
  mongo = await MongoMemoryServer.create();
  Object.assign(process.env, {
    MONGODB_URI: mongo.getUri("teach"),
    JWT_SECRET: "test-secret",
    ADMIN_JWT_SECRET: "test-admin-secret",
    VERCEL: "1",
    OTP_PEPPER: "pepper",
    SMS_PROVIDER: "mock",
    LIVEKIT_URL: "ws://localhost:7880",
    LIVEKIT_API_KEY: "devkey",
    LIVEKIT_API_SECRET: "secret",
  });
  const app = (await import("../src/index.js")).default;
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await (await import("../src/db.js")).connectDb();

  a = await account("9100000001", "");
  b = await account("9100000002", "");
  s1 = await account("9876500918", "Asha");
  s2 = await account("9100000004", "Ravi");
  s3 = await account("9100000005", "Other kid");
  const { Teacher } = await import("../src/models/Teacher.js");
  const { Course } = await import("../src/models/Course.js");
  const { CourseBatch } = await import("../src/models/CourseBatch.js");
  const { CourseTeacher } = await import("../src/models/CourseTeacher.js");
  const { Enrollment } = await import("../src/models/Enrollment.js");
  const { ClassSession } = await import("../src/models/ClassSession.js");
  await Teacher.init();
  const [ta, tb] = await Teacher.create([
    { phoneE164: "+919100000001", name: "Asha Ma'am" },
    { phoneE164: "+919100000002", name: "Bharat Sir" },
  ]);
  const course = (slug: string) => ({ title: slug, slug, description: "d", detailDescription: "d", track: "maths", pricePaise: 900 });
  const [c1, c2] = await Course.create([course("maths-a"), course("english-b")]);
  const span = { startsAt: new Date(Date.now() - 864e5), endsAt: new Date(Date.now() + 30 * 864e5) };
  const [b1, b2] = await CourseBatch.create([
    { course: c1!._id, code: "A1", ...span },
    { course: c2!._id, code: "B1", ...span },
  ]);
  await CourseTeacher.create([
    { course: c1!._id, teacher: ta!._id, subjectLabel: "Maths" },
    { course: c2!._id, teacher: tb!._id, subjectLabel: "English" },
  ]);
  for (const [u, batch] of [[s1, b1], [s2, b1], [s3, b2]] as const) {
    await Enrollment.create({ user: u.id, batch: batch!._id, source: "admin", purchasedAt: new Date() });
  }
  const soon = new Date(Date.now() + 3600_000);
  const [mine, theirs, open] = await ClassSession.create([
    { batch: b1!._id, title: "Fractions", subject: "Maths", startsAt: soon, durationMinutes: 45, teacher: ta!._id, teacherName: ta!.name },
    { batch: b2!._id, title: "Nouns", subject: "English", startsAt: soon, durationMinutes: 45, teacher: tb!._id, teacherName: tb!.name },
    { batch: b1!._id, title: "Unassigned", subject: "Maths", startsAt: soon, durationMinutes: 45 },
  ]);
  Object.assign(ids, {
    ta: String(ta!._id), c1: String(c1!._id), c2: String(c2!._id), b1: String(b1!._id), b2: String(b2!._id),
    mine: String(mine!._id), theirs: String(theirs!._id), open: String(open!._id),
  });
});

after(async () => {
  server.close();
  await (await import("mongoose")).default.disconnect();
  await mongo.stop();
});

test("a learner cannot open the teacher panel", async () => {
  assert.equal((await call("GET", "/api/teach/overview")).status, 401);
  assert.equal((await call("GET", "/api/teach/overview", s1.token)).status, 403);
  assert.equal((await call("GET", "/api/teach/homework", s1.token)).status, 403);
});

test("batches, courses and the dashboard cover only the teacher's own courses", async () => {
  const batches = (await call("GET", "/api/teach/batches", a.token)).body.batches as Json[];
  assert.deepEqual(batches.map((x) => x.id), [ids.b1]);
  const courses = (await call("GET", "/api/teach/courses", a.token)).body.courses as Json[];
  assert.deepEqual(courses.map((c) => c.id), [ids.c1]);
  assert.equal(courses[0]!.students, 2);
  assert.deepEqual(courses[0]!.subjects, ["Maths"]);
  const o = (await call("GET", "/api/teach/overview", a.token)).body;
  assert.equal(o.stats.courses, 1);
  assert.equal(o.stats.students, 2);
  assert.equal(o.nextClass.courseTitle, "maths-a");
});

test("class lists hold own and unassigned classes of own batches, never another teacher's", async () => {
  const r = await call("GET", "/api/teach/classes?scope=upcoming", a.token);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.items.map((x: Json) => x.id).sort(), [ids.mine, ids.open].sort());
  assert.equal(r.body.total, 2);
  assert.equal(r.body.limit, 10);
  const paged = await call("GET", "/api/teach/classes?scope=upcoming&limit=1&page=2", a.token);
  assert.equal(paged.body.items.length, 1);
  const theirs = (await call("GET", "/api/teach/classes?scope=all", b.token)).body.items.map((x: Json) => x.id);
  assert.deepEqual(theirs, [ids.theirs]);
  assert.equal((await call("GET", `/api/teach/classes?batchId=${ids.b2}`, a.token)).status, 403);
  assert.equal((await call("GET", `/api/teach/classes/${ids.theirs}`, a.token)).status, 403);
  assert.equal((await call("GET", `/api/teach/classes/${ids.theirs}/report`, a.token)).status, 403);
  assert.equal((await call("GET", `/api/teach/sessions/${ids.theirs}/report`, a.token)).status, 403);
  // Teacher B is not on course A's faculty, so cannot take its unassigned class either.
  assert.equal((await call("PUT", `/api/teach/sessions/${ids.open}/materials`, b.token, { recordingUrl: "", attachments: [] })).status, 403);
  const detail = await call("GET", `/api/teach/classes/${ids.mine}`, a.token);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.class.enrolled, 2);
  assert.equal(detail.body.canEdit, true);
});

test("a teacher schedules classes only in their own batches", async () => {
  const details = { title: "Decimals", subject: "Maths", startsAt: new Date(Date.now() + 864e5).toISOString(), durationMinutes: 30 };
  assert.equal((await call("POST", "/api/teach/sessions", a.token, { ...details, batchId: ids.b2 })).status, 403);
  assert.equal((await call("POST", "/api/teach/sessions", a.token, { ...details, batchId: ids.b1 })).status, 201);
});

test("students of a batch come with masked phone numbers, and only for the batch's teacher", async () => {
  assert.equal((await call("GET", `/api/teach/batches/${ids.b2}/students`, a.token)).status, 403);
  const r = await call("GET", `/api/teach/batches/${ids.b1}/students`, a.token);
  assert.equal(r.status, 200);
  assert.equal(r.body.total, 2);
  const asha = r.body.items.find((x: Json) => x.name === "Asha");
  assert.equal(asha.phone, "98xxxxx918");
  assert.ok(!JSON.stringify(r.body).includes("9876500918"));
  const q = await call("GET", `/api/teach/batches/${ids.b1}/students?q=rav`, a.token);
  assert.deepEqual(q.body.items.map((x: Json) => x.name), ["Ravi"]);
});

test("homework belongs to the teacher who set it and reaches the batch's learners", async () => {
  const due = new Date(Date.now() + 3 * 864e5).toISOString();
  assert.equal((await call("POST", "/api/teach/homework", a.token, { courseId: ids.c2, title: "X", dueAt: due })).status, 403);
  assert.equal((await call("POST", "/api/teach/homework", a.token, { sessionId: ids.theirs, title: "X", dueAt: due })).status, 403);
  assert.equal((await call("POST", "/api/teach/homework", a.token, { sessionId: ids.mine, title: "X", dueAt: due, attachmentUrl: "http://x.test/a.pdf" })).status, 400);
  const made = await call("POST", "/api/teach/homework", a.token, {
    sessionId: ids.mine, title: "Worksheet 1", description: "Do 1–10", dueAt: due, attachmentUrl: "https://cdn.example.com/w1.pdf",
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const hw = made.body.homework;
  assert.deepEqual([hw.courseId, hw.batchId, hw.sessionId, hw.mine], [ids.c1, ids.b1, ids.mine, true]);

  assert.equal((await call("GET", "/api/teach/homework", b.token)).body.total, 0);
  assert.equal((await call("PATCH", `/api/teach/homework/${hw.id}`, b.token, { title: "Hacked" })).status, 403);
  assert.equal((await call("DELETE", `/api/teach/homework/${hw.id}`, b.token)).status, 403);
  assert.equal((await call("PATCH", `/api/teach/homework/${hw.id}`, a.token, { title: "Worksheet one" })).status, 200);
  const list = await call("GET", `/api/teach/homework?sessionId=${ids.mine}`, a.token);
  assert.deepEqual(list.body.items.map((x: Json) => x.title), ["Worksheet one"]);

  const { Enrollment } = await import("../src/models/Enrollment.js");
  const enr = await Enrollment.findOne({ user: s1.id }).lean();
  const program = await call("GET", `/api/me/enrollments/${enr!._id}/program`, s1.token);
  assert.equal(program.status, 200);
  const seen = program.body.homework.find((h: Json) => h.id === hw.id);
  assert.equal(seen.title, "Worksheet one");
  assert.equal(seen.sessionId, ids.mine);
});

const quiz = (courseId: string) => ({
  courseId,
  title: "Fractions quiz",
  subject: "Maths",
  durationMins: 10,
  published: true,
  questions: [
    { text: "1/2 + 1/2 = ?", options: ["0", "1", "2", "1/4"], correctIndex: 1, marks: 2 },
    { text: "Half of 10?", options: ["2", "5", "8", "10"], correctIndex: 1 },
  ],
});

test("a teacher's published quiz appears in the program's tests; others cannot see or change it", async () => {
  assert.equal((await call("POST", "/api/teach/tests", a.token, quiz(ids.c2!))).status, 403);
  assert.equal((await call("POST", "/api/teach/tests", a.token, { ...quiz(ids.c1!), questions: [{ text: "?", options: ["a", "b"], correctIndex: 0 }] })).status, 400);
  const made = await call("POST", "/api/teach/tests", a.token, quiz(ids.c1!));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const id = made.body.id;

  const learner = await call("GET", `/api/tests?courseId=${ids.c1}`, s1.token);
  const listed = learner.body.tests.find((t: Json) => t.id === id);
  assert.ok(listed, "teacher's test is listed for the course");
  assert.equal(listed.totalMarks, 3);

  assert.equal((await call("GET", `/api/teach/tests/${id}`, b.token)).status, 403);
  assert.equal((await call("PATCH", `/api/teach/tests/${id}`, b.token, { published: false })).status, 403);
  assert.equal((await call("GET", "/api/teach/tests", b.token)).body.total, 0);

  const full = await call("GET", `/api/teach/tests/${id}`, a.token);
  assert.equal(full.body.test.questions[0].correctIndex, 1);
  assert.equal((await call("PATCH", `/api/teach/tests/${id}`, a.token, { published: false })).status, 200);
  const after = await call("GET", `/api/tests?courseId=${ids.c1}`, s1.token);
  assert.ok(!after.body.tests.some((t: Json) => t.id === id));
  const mine = await call("GET", "/api/teach/tests", a.token);
  assert.deepEqual([mine.body.total, mine.body.items[0].published, mine.body.items[0].questionCount], [1, false, 2]);
});

test("doubts are limited to the teacher's batches", async () => {
  const { Doubt } = await import("../src/support/models.js");
  const d = await Doubt.create({ user: s3.id, batch: ids.b2, subject: "English", text: "What is a noun?" });
  const forA = await call("GET", "/api/teach/doubts", a.token);
  assert.ok(!forA.body.doubts.some((x: Json) => x.id === String(d._id)));
  assert.equal((await call("POST", `/api/teach/doubts/${d._id}/answer`, a.token, { answer: "A word" })).status, 404);
  const forB = await call("GET", "/api/teach/doubts", b.token);
  assert.ok(forB.body.doubts.some((x: Json) => x.id === String(d._id)));
});

test("note uploads accept only PDFs, pictures and slides up to 25 MB, under the teacher's folder", async () => {
  const presign = (body: Json) => call("POST", "/api/teach/uploads/presign", a.token, body);
  assert.equal((await presign({ fileName: "a.exe", contentType: "application/x-msdownload", size: 10 })).status, 400);
  assert.equal((await presign({ fileName: "a.pdf", contentType: "application/pdf", size: 26 * 1024 * 1024 })).status, 400);
  const ok = await presign({ fileName: "Chapter 1 Notes.pdf", contentType: "application/pdf", size: 2048 });
  // 503 where S3 is not configured; otherwise the key sits under the teacher's folder.
  assert.ok([200, 503].includes(ok.status), JSON.stringify(ok.body));
  if (ok.status === 200) assert.match(ok.body.publicUrl, new RegExp(`/class-notes/${ids.ta}/\\d{4}-\\d{2}/[a-f0-9]{8}-chapter-1-notes\\.pdf$`));
});
