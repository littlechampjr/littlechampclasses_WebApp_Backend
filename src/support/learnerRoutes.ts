import { subDays } from "date-fns";
import { Router } from "express";
import mongoose from "mongoose";
import { z } from "zod";
import { handle, perUserLimit } from "../live/http.js";
import { HttpError } from "../live/service.js";
import { requireAuth } from "../middleware/auth.js";
import { Enrollment } from "../models/Enrollment.js";
import { doubtDto } from "./doubts.js";
import { Doubt, Notice, ParentMeeting } from "./models.js";

/** Help outside class for learners and parents: doubts, notices and parent-teacher meetings. */
export const supportRouter = Router();
supportRouter.use(requireAuth, perUserLimit(120, 60_000));

const myBatches = (userId: string) => Enrollment.find({ user: userId, status: "active" }).distinct("batch");

supportRouter.get(
  "/doubts",
  handle(async (req, res) => {
    const rows = await Doubt.find({ user: req.userId }).sort({ createdAt: -1 }).limit(50).lean();
    res.json({ doubts: rows.map(doubtDto) });
  }),
);

supportRouter.post(
  "/doubts",
  perUserLimit(10, 60 * 60_000),
  handle(async (req, res) => {
    const parsed = z
      .object({
        batchId: z.string().refine((v) => mongoose.isValidObjectId(v)),
        subject: z.string().trim().min(1).max(60),
        text: z.string().trim().min(3).max(1000),
      })
      .safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "Choose a subject and type your question");
    const { batchId, subject, text } = parsed.data;
    if (!(await Enrollment.exists({ user: req.userId, batch: batchId, status: "active" }))) {
      throw new HttpError(403, "Join a program to ask a question");
    }
    const doubt = await Doubt.create({ user: req.userId, batch: batchId, subject, text });
    res.status(201).json({ doubt: doubtDto(doubt) });
  }),
);

supportRouter.get(
  "/notices",
  handle(async (req, res) => {
    const rows = await Notice.find({
      batch: { $in: [null, ...(await myBatches(req.userId!))] },
      createdAt: { $gte: subDays(new Date(), 60) },
    })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    res.json({ notices: rows.map((n) => ({ id: n._id.toString(), title: n.title, body: n.body, at: n.createdAt.toISOString() })) });
  }),
);

supportRouter.get(
  "/meetings",
  handle(async (req, res) => {
    const rows = await ParentMeeting.find({
      batch: { $in: await myBatches(req.userId!) },
      startsAt: { $gte: subDays(new Date(), 1) },
      user: { $in: [null, req.userId] },
    })
      .sort({ startsAt: 1 })
      .limit(100)
      .lean();
    res.json({
      meetings: rows
        .filter((m) => m.user || m.startsAt.getTime() > Date.now())
        .map((m) => ({
          id: m._id.toString(),
          batchId: String(m.batch),
          teacherName: m.teacherName,
          startsAt: m.startsAt.toISOString(),
          durationMinutes: m.durationMinutes,
          mine: Boolean(m.user),
          meetUrl: m.user ? m.meetUrl : "",
        })),
    });
  }),
);

supportRouter.post(
  "/meetings/:id/book",
  handle(async (req, res) => {
    const slot = mongoose.isValidObjectId(req.params.id) ? await ParentMeeting.findById(req.params.id).lean() : null;
    if (!slot) throw new HttpError(404, "This time is no longer available");
    const { userId } = req;
    if (!(await Enrollment.exists({ user: userId, batch: slot.batch, status: "active" }))) {
      throw new HttpError(403, "This meeting is for another batch");
    }
    if (await ParentMeeting.exists({ user: userId, batch: slot.batch, startsAt: { $gt: new Date() } })) {
      throw new HttpError(409, "You already have a meeting booked. Cancel it to choose another time.");
    }
    // Matching on `user: null` decides a race between two parents.
    const r = await ParentMeeting.updateOne({ _id: slot._id, user: null, startsAt: { $gt: new Date() } }, { $set: { user: userId } });
    if (r.modifiedCount === 0) throw new HttpError(409, "Someone just took this time. Please choose another.");
    res.json({ ok: true });
  }),
);

supportRouter.post(
  "/meetings/:id/cancel",
  handle(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) throw new HttpError(400, "Invalid meeting");
    const r = await ParentMeeting.updateOne(
      { _id: req.params.id, user: req.userId, startsAt: { $gt: new Date() } },
      { $set: { user: null } },
    );
    if (r.modifiedCount === 0) throw new HttpError(409, "This meeting can no longer be cancelled");
    res.json({ ok: true });
  }),
);
