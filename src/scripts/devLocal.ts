/**
 * `npm run dev:local` — the API on a throwaway local database with demo data, so development never
 * touches a shared one. Run `livekit-server --dev --bind 0.0.0.0` in another terminal for live video.
 *
 * Data stays in `.local-db` between runs. Login codes are sent by SMS using the SMS_* values in `.env`,
 * so use your own number. Without them, or with `SMS_PROVIDER=mock`, the code is printed here instead.
 * Admin panel: admin@local.test / localadmin. Add a teacher's number there to open the studio.
 *
 * To run a second copy beside the first: LOCAL_DB_PORT=27019 LOCAL_DB_PATH=.local-db-2 PORT=4200
 * LOCAL_ADMIN_URL=http://localhost:3101 npm run dev:local
 */
import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import { promisify } from "node:util";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

const dbPath = process.env.LOCAL_DB_PATH || ".local-db";
mkdirSync(dbPath, { recursive: true });
const mongo = await MongoMemoryServer.create({
  instance: { port: Number(process.env.LOCAL_DB_PORT) || 27018, dbName: "littlechamp_dev", dbPath, storageEngine: "wiredTiger" },
});
process.env.MONGODB_URI = mongo.getUri("littlechamp_dev");
// A .env copied from the server must not decide which browsers may call the local API.
process.env.FRONTEND_URL = process.env.LOCAL_WEB_URL || "http://localhost:3000";
process.env.ADMIN_FRONTEND_URL = process.env.LOCAL_ADMIN_URL || "http://localhost:3001";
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
// Fun Zone sample content (local only), so the tab is not empty on a fresh database.
const { FunVideo } = await import("../learn/models.js");
const { Test } = await import("../models/Test.js");
const { todayYmd, ymdInTz, zonedDayStartUtc } = await import("../util/scheduleTime.js");
if ((await FunVideo.countDocuments()) === 0) {
  const clip = (n: number) =>
    n % 2
      ? "https://connectcrmfile.s3.ap-south-1.amazonaws.com/Toast+-+Animated+Short+Film+by+GULU+%23bread+%23animation+%23cartoon_720p.mp4"
      : "https://connectcrmfile.s3.ap-south-1.amazonaws.com/CEREAL!+-+Animated+Student+Film_1080p.mp4";
  const bites = ["Why do we have day and night?", "How do plants drink water?", "What makes a rainbow?", "Why is the sea salty?", "How do magnets work?", "Where does rain come from?"];
  const wonders = ["The story of zero", "How do bees make honey?", "Why do leaves change colour?"];
  await FunVideo.create([
    ...bites.map((title, i) => ({ kind: "bite", title, subject: i % 2 ? "Science" : "EVS", videoUrl: clip(i), durationSec: 90 + i * 10, sortOrder: i })),
    ...wonders.map((title, i) => ({ kind: "wonder", title, subject: "Science", videoUrl: clip(i + 1), durationSec: 180, publishAt: new Date(Date.now() - i * 864e5) })),
  ]);
}
{
  const tz = process.env.SCHEDULE_TZ || "Asia/Kolkata";
  const q = (id: string, text: string, options: string[], answer: number, explanation: string) => ({
    publicId: id, sectionId: "main", type: "single" as const, text, marks: 1, explanation,
    options: options.map((o, i) => ({ id: String.fromCharCode(97 + i), text: o })),
    correctOptionId: String.fromCharCode(97 + answer),
  });
  const sets = [
    { title: "Number Ninja", subject: "Maths", questions: [
      q("q1", "What is 12 × 3?", ["32", "36", "38", "42"], 1, "12 × 3 = 36."),
      q("q2", "Which number is a factor of 24?", ["5", "7", "8", "9"], 2, "24 ÷ 8 = 3, so 8 is a factor."),
      q("q3", "Half of 90 is…", ["40", "45", "50", "55"], 1, "90 ÷ 2 = 45."),
      q("q4", "Which is the smallest?", ["0.5", "0.05", "0.55", "5"], 1, "0.05 has the fewest tenths."),
      q("q5", "How many sides does a hexagon have?", ["5", "6", "7", "8"], 1, "Hexa means six.") ] },
    { title: "Science Spark", subject: "Science", questions: [
      q("q1", "Which gas do plants take in?", ["Oxygen", "Carbon dioxide", "Nitrogen", "Helium"], 1, "Plants use carbon dioxide to make food."),
      q("q2", "Which planet is called the Red Planet?", ["Venus", "Mars", "Jupiter", "Saturn"], 1, "Iron dust makes Mars look red."),
      q("q3", "Water boils at…", ["50 °C", "80 °C", "100 °C", "120 °C"], 2, "At sea level, water boils at 100 °C."),
      q("q4", "Which part of the plant makes food?", ["Root", "Stem", "Leaf", "Flower"], 2, "Leaves make food using sunlight."),
      q("q5", "Our body's largest organ is the…", ["Heart", "Skin", "Brain", "Liver"], 1, "Skin covers the whole body.") ] },
    { title: "Word Wizard", subject: "English", questions: [
      q("q1", "Pick the noun:", ["run", "happy", "river", "quickly"], 2, "A river is a thing, so it is a noun."),
      q("q2", "Opposite of 'ancient' is…", ["old", "modern", "huge", "tiny"], 1, "Modern means new."),
      q("q3", "Plural of 'child' is…", ["childs", "children", "childes", "child"], 1, "Child → children."),
      q("q4", "Which word is spelt right?", ["beautifull", "beutiful", "beautiful", "beautyful"], 2, "B-E-A-U-T-I-F-U-L."),
      q("q5", "'She ___ to school every day.'", ["go", "goes", "going", "gone"], 1, "She goes (present simple, he/she/it).") ] },
  ];
  const today = todayYmd(tz);
  for (let i = 0; i < sets.length; i++) {
    const day = ymdInTz(new Date(zonedDayStartUtc(today, tz).getTime() - i * 864e5), tz);
    const set = sets[i]!;
    await Test.updateOne(
      { slug: `daily-${day}` },
      {
        $setOnInsert: {
          title: set.title, subject: set.subject, kind: "daily", dailyOn: day, startAt: zonedDayStartUtc(day, tz),
          durationMins: 5, totalMarks: set.questions.length, isActive: true, sections: [{ id: "main", title: set.subject, order: 0 }],
          questions: set.questions, generalInstructions: "Five quick questions. Take your time!",
        },
      },
      { upsert: true },
    );
  }
}
console.log('[dev] "Fun with Factors" starts in about 2 minutes. Login codes go by', process.env.SMS_PROVIDER === "mock" || !process.env.SMS_API_URL ? "this terminal" : "SMS");
console.log("[dev] Admin panel: admin@local.test / localadmin");

const stop = () => void mongo.stop().finally(() => process.exit(0));
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
