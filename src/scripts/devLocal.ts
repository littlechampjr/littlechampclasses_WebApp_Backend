/**
 * `npm run dev:local` — the API on a throwaway local database with demo data, so development never
 * touches a shared one. Run `livekit-server --dev --bind 0.0.0.0` in another terminal for live video.
 *
 * Data stays in `.local-db` between runs. Login codes are sent by SMS using the SMS_* values in `.env`,
 * so use your own number. Without them, or with `SMS_PROVIDER=mock`, the code is printed here instead.
 * Admin panel: admin@local.test / localadmin. Add a teacher's number there to open the studio.
 */
import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import { promisify } from "node:util";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

const dbPath = ".local-db";
mkdirSync(dbPath, { recursive: true });
const mongo = await MongoMemoryServer.create({
  instance: { port: 27018, dbName: "littlechamp_dev", dbPath, storageEngine: "wiredTiger" },
});
process.env.MONGODB_URI = mongo.getUri("littlechamp_dev");
// A .env copied from the server must not decide which browsers may call the local API.
process.env.FRONTEND_URL = "http://localhost:3000";
process.env.ADMIN_FRONTEND_URL = "http://localhost:3001";
process.env.LIVEKIT_URL ||= "ws://localhost:7880";
process.env.LIVEKIT_API_KEY ||= "devkey";
process.env.LIVEKIT_API_SECRET ||= "secret";

const probe = await mongoose.createConnection(process.env.MONGODB_URI).asPromise();
const isNew = (await probe.collection("courses").countDocuments()) === 0;
await probe.close();
// Seeding replaces existing classes, so only a new database gets it. Delete `.local-db` to start over.
for (const script of isNew ? ["seed", "seedTests"] : []) {
  // Must not block: this process also drains mongod's log output, and mongod stalls if that stops.
  const { stdout } = await promisify(execFile)("npx", ["tsx", `src/scripts/${script}.ts`], { env: process.env });
  process.stdout.write(stdout);
}

await import("../index.js");
const { connectDb } = await import("../db.js");
await connectDb();
const { Admin } = await import("../models/Admin.js");
const { ClassSession } = await import("../models/ClassSession.js");
const { LiveClass } = await import("../live/models.js");
const { Course } = await import("../models/Course.js");
const { CourseBatch } = await import("../models/CourseBatch.js");
const { Enrollment } = await import("../models/Enrollment.js");
const { Teacher } = await import("../models/Teacher.js");
const { User } = await import("../models/User.js");
const { MASTER_PROGRAM_SLUG } = await import("./premiumMasterPurchaseSeed.js");
const bcrypt = (await import("bcryptjs")).default;

const upsert = { upsert: true, returnDocument: "after" } as const;
await Admin.updateOne(
  { email: "admin@local.test" },
  { $setOnInsert: { passwordHash: await bcrypt.hash("localadmin", 10), role: "admin", permissions: [], isActive: true } },
  { upsert: true },
);
const teacher = await Teacher.findOneAndUpdate(
  { phoneE164: "+919876543211" },
  { $setOnInsert: { name: "Priya Ma'am", bioLine: "Local test teacher", isActive: true } },
  upsert,
);
const demoBatch = (await Enrollment.findOne({ status: "active" }).sort({ createdAt: 1 }).lean())?.batch;
if (isNew && demoBatch) {
  // Both students get the demo and the full-year program, so every learner screen has data.
  const master = await Course.findOne({ slug: MASTER_PROGRAM_SLUG }).lean();
  const masterBatch = await CourseBatch.findOne({ course: master?._id }).lean();
  for (const [phoneE164, childName] of [["+919876543210", "QA Learner"], ["+919876543212", "Ravi"]] as const) {
    const user = await User.findOneAndUpdate(
      { phoneE164 },
      { $setOnInsert: { childName, childGrade: 7, learningGoal: "School Curriculum", profileComplete: true } },
      upsert,
    );
    for (const batch of [demoBatch, masterBatch?._id]) {
      if (!batch) continue;
      await Enrollment.updateOne(
        { user: user._id, batch },
        { $setOnInsert: { status: "active", source: "admin", purchasedAt: new Date() } },
        { upsert: true },
      );
    }
  }
}
if (demoBatch) {
  // Each restart moves the demo class to "soon" instead of leaving a row of classes nobody started.
  const started = await LiveClass.distinct("session", { startedAt: { $ne: null } });
  await ClassSession.deleteMany({ title: "Fun with Factors", _id: { $nin: started } });
  await ClassSession.create({
    batch: demoBatch,
    startsAt: new Date(Date.now() + 2 * 60_000),
    durationMinutes: 60,
    subject: "Maths",
    title: "Fun with Factors",
    teacher: teacher._id,
    teacherName: teacher.name,
  });
}
console.log('[dev] "Fun with Factors" starts in about 2 minutes. Login codes go by', process.env.SMS_PROVIDER === "mock" || !process.env.SMS_API_URL ? "this terminal" : "SMS");
console.log("[dev] Admin panel: admin@local.test / localadmin");

const stop = () => void mongo.stop().finally(() => process.exit(0));
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
