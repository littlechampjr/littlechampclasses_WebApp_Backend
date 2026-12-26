import { Router } from "express";
import mongoose from "mongoose";
import { z } from "zod";
import { env } from "../env.js";
import { currentUser, handle, perUserLimit } from "../live/http.js";
import { HttpError } from "../live/service.js";
import { requireAuth } from "../middleware/auth.js";
import { LiveClass } from "../live/models.js";
import { ClassSession } from "../models/ClassSession.js";
import { Enrollment } from "../models/Enrollment.js";
import { Test } from "../models/Test.js";
import { TestAttempt } from "../models/TestAttempt.js";
import { dayMonthLabelInTz, durationLabel, timeHmInTz, todayYmd, weekdayShortInTz } from "../util/scheduleTime.js";
import { FUN_VIDEO_KINDS, FunVideo, LearningDay } from "./models.js";
import { buildReportCard } from "./reportCard.js";
import { learningStreak } from "./streak.js";

export const learnRouter = Router();
learnRouter.use(requireAuth, perUserLimit(120, 60_000));

const me = (userId: string) => new mongoose.Types.ObjectId(userId);
const forGrade = (grade: number | null | undefined) =>
  grade ? { $or: [{ grades: { $size: 0 } }, { grades: grade }] } : {};

type VideoRow = {
  _id: mongoose.Types.ObjectId;
  kind: string;
  title: string;
  subject: string;
  videoUrl: string;
  thumbnailUrl: string;
  durationSec: number;
  publishAt: Date;
};
const videoDto = (v: VideoRow) => ({
  id: String(v._id),
  kind: v.kind,
  title: v.title,
  subject: v.subject,
  videoUrl: v.videoUrl,
  thumbnailUrl: v.thumbnailUrl,
  durationSec: v.durationSec,
  publishedAt: v.publishAt.toISOString(),
});

function publishedVideos(kind: string, grade: number | null | undefined) {
  return FunVideo.find({ kind, isActive: true, publishAt: { $lte: new Date() }, ...forGrade(grade) })
    .sort({ publishAt: -1, sortOrder: 1 })
    .select("kind title subject videoUrl thumbnailUrl durationSec publishAt")
    .lean<VideoRow[]>();
}

/** Daily challenges up to today, newest first, with this child's best try. */
async function challenges(userId: mongoose.Types.ObjectId, grade: number | null | undefined, limit: number) {
  const today = todayYmd(env.scheduleTz);
  const tests = await Test.find({ kind: "daily", isActive: true, dailyOn: { $ne: null, $lte: today }, ...forGrade(grade) })
    .sort({ dailyOn: -1 })
    .limit(limit)
    .select("title subject dailyOn durationMins totalMarks questions.publicId")
    .lean();
  const attempts = await TestAttempt.find({ user: userId, status: "submitted", test: { $in: tests.map((t) => t._id) } })
    .select("test result.accuracyPct result.correct submittedAt")
    .lean();
  return tests.map((t) => {
    const mine = attempts.filter((a) => String(a.test) === String(t._id));
    const best = mine.reduce<(typeof mine)[number] | null>(
      (b, a) => (!b || (a.result?.accuracyPct ?? 0) > (b.result?.accuracyPct ?? 0) ? a : b),
      null,
    );
    return {
      id: String(t._id),
      title: t.title,
      subject: t.subject ?? "",
      day: t.dailyOn!,
      isToday: t.dailyOn === today,
      questionCount: t.questions.length,
      durationMins: t.durationMins,
      done: Boolean(best),
      bestAccuracyPct: best?.result?.accuracyPct ?? null,
      bestAttemptId: best ? String(best._id) : null,
    };
  });
}

learnRouter.get(
  "/streak",
  handle(async (req, res) => {
    res.json(await learningStreak(me(req.userId!)));
  }),
);

const reportQuery = z.object({
  batchId: z.string().regex(/^[a-f\d]{24}$/i).optional(),
  weekOffset: z.coerce.number().int().default(0),
});

learnRouter.get(
  "/report-card",
  handle(async (req, res) => {
    const q = reportQuery.safeParse(req.query);
    if (!q.success) throw new HttpError(400, "Invalid report card request");
    res.json(await buildReportCard(me(req.userId!), q.data.batchId, q.data.weekOffset));
  }),
);

/** Everything on the Fun Zone tab in one call. */
learnRouter.get(
  "/fun-zone",
  handle(async (req, res) => {
    const user = await currentUser(req);
    const [streak, bites, wonders, daily] = await Promise.all([
      learningStreak(user._id),
      publishedVideos("bite", user.childGrade).limit(20),
      publishedVideos("wonder", user.childGrade).limit(10),
      challenges(user._id, user.childGrade, 14),
    ]);
    res.json({
      streak,
      bites: bites.map(videoDto),
      wonderOfTheDay: wonders[0] ? videoDto(wonders[0]) : null,
      moreWonders: wonders.slice(1).map(videoDto),
      todayChallenge: daily.find((c) => c.isToday) ?? null,
      challenges: daily,
    });
  }),
);

const listQuery = z.object({
  kind: z.enum(FUN_VIDEO_KINDS),
  page: z.coerce.number().int().min(1).max(200).default(1),
});
const PAGE = 24;

learnRouter.get(
  "/videos",
  handle(async (req, res) => {
    const q = listQuery.safeParse(req.query);
    if (!q.success) throw new HttpError(400, "Invalid video list request");
    const user = await currentUser(req);
    const rows = await publishedVideos(q.data.kind, user.childGrade)
      .skip((q.data.page - 1) * PAGE)
      .limit(PAGE + 1);
    res.json({ videos: rows.slice(0, PAGE).map(videoDto), hasMore: rows.length > PAGE });
  }),
);

learnRouter.get(
  "/challenges",
  handle(async (req, res) => {
    const user = await currentUser(req);
    res.json({ challenges: await challenges(user._id, user.childGrade, 60) });
  }),
);

const activitySchema = z.object({
  /** Seconds watched since the last report: the player reports every 30 seconds or so. */
  seconds: z.number().int().min(1).max(120),
  funVideoId: z.string().regex(/^[a-f\d]{24}$/i).optional(),
  /** Set on the first report of a viewing, to count the view once. */
  started: z.boolean().optional(),
});
/** Cap per day, so a video left playing all night does not inflate the report card. */
const MAX_VIDEO_SECONDS_PER_DAY = 6 * 60 * 60;

learnRouter.post(
  "/activity",
  perUserLimit(20, 60_000),
  handle(async (req, res) => {
    const parsed = activitySchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "Invalid activity");
    const user = me(req.userId!);
    const ymd = todayYmd(env.scheduleTz);
    await LearningDay.updateOne(
      { user, ymd, videoSeconds: { $lte: MAX_VIDEO_SECONDS_PER_DAY - parsed.data.seconds } },
      { $inc: { videoSeconds: parsed.data.seconds } },
    ).then(async (r) => {
      // No row yet for today (or the cap is reached): create it, ignoring the race with a parallel report.
      if (r.matchedCount === 0) {
        await LearningDay.create({ user, ymd, videoSeconds: parsed.data.seconds }).catch((err: { code?: number }) => {
          if (err.code !== 11000) throw err;
        });
      }
    });
    if (parsed.data.funVideoId && parsed.data.started) {
      await FunVideo.updateOne({ _id: parsed.data.funVideoId }, { $inc: { views: 1 } });
    }
    res.json({ ok: true });
  }),
);

const recordingsQuery = z.object({
  batchId: z.string().regex(/^[a-f\d]{24}$/i).optional(),
  subject: z.string().trim().max(80).optional(),
  page: z.coerce.number().int().min(1).max(500).default(1),
});

/** Past classes that have a recording or class notes, newest first: the "watch again" library. */
learnRouter.get(
  "/recordings",
  handle(async (req, res) => {
    const q = recordingsQuery.safeParse(req.query);
    if (!q.success) throw new HttpError(400, "Invalid request");
    const batches = (await Enrollment.find({ user: me(req.userId!), status: "active" }).distinct("batch")).map(String);
    if (q.data.batchId && !batches.includes(q.data.batchId)) throw new HttpError(404, "You are not in this batch");
    const inBatches = (q.data.batchId ? [q.data.batchId] : batches).map((b) => new mongoose.Types.ObjectId(b));
    const past = await ClassSession.find({ batch: { $in: inBatches }, startsAt: { $lte: new Date() } }).distinct("_id");
    const withMedia = await LiveClass.find({
      session: { $in: past },
      $or: [{ recordingUrl: { $nin: ["", null] } }, { "attachments.0": { $exists: true } }],
    })
      .select("session recordingUrl attachments")
      .lean();
    const media = new Map(withMedia.map((l) => [String(l.session), l]));
    const filter = { _id: { $in: withMedia.map((l) => l.session) } };
    const subjects = (await ClassSession.find(filter).distinct("subject")).filter(Boolean).sort();
    const rows = await ClassSession.find(q.data.subject ? { ...filter, subject: q.data.subject } : filter)
      .sort({ startsAt: -1 })
      .skip((q.data.page - 1) * PAGE)
      .limit(PAGE + 1)
      .lean();
    const tz = env.scheduleTz;
    res.json({
      subjects,
      hasMore: rows.length > PAGE,
      classes: rows.slice(0, PAGE).map((c) => {
        const m = media.get(String(c._id));
        return {
          id: String(c._id),
          title: c.title,
          subject: c.subject,
          teacherName: c.teacherName ?? "",
          startsAt: c.startsAt.toISOString(),
          dayLabel: `${weekdayShortInTz(c.startsAt, tz)}, ${dayMonthLabelInTz(c.startsAt, tz)} · ${timeHmInTz(c.startsAt, tz)}`,
          durationLabel: durationLabel(c.durationMinutes),
          recordingUrl: m?.recordingUrl ?? "",
          attachments: (m?.attachments ?? []).map((a) => ({ title: a.title ?? "", url: a.url ?? "" })),
        };
      }),
    });
  }),
);
