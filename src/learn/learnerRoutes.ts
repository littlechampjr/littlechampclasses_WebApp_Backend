import { Router } from "express";
import mongoose from "mongoose";
import { z } from "zod";
import { env } from "../env.js";
import { currentUser, handle, perUserLimit } from "../live/http.js";
import { HttpError } from "../live/service.js";
import { requireAuth } from "../middleware/auth.js";
import { Test } from "../models/Test.js";
import { TestAttempt } from "../models/TestAttempt.js";
import { todayYmd } from "../util/scheduleTime.js";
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
