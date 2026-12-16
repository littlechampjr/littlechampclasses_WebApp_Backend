import { Router } from "express";
import { handle, perUserLimit } from "../live/http.js";
import { requireTeacher } from "../live/teacherRoutes.js";
import { requireAuth } from "../middleware/auth.js";
import { answerDoubt, doubtQueue } from "./doubts.js";

export const teacherDoubtsRouter = Router();
teacherDoubtsRouter.use(requireAuth, perUserLimit(120, 60_000));

teacherDoubtsRouter.get(
  "/",
  handle(async (req, res) => {
    await requireTeacher(req);
    res.json({ doubts: await doubtQueue(req.query.answered === "1") });
  }),
);

teacherDoubtsRouter.post(
  "/:id/answer",
  handle(async (req, res) => {
    const me = await requireTeacher(req);
    await answerDoubt(req.params.id, req.body, me.name);
    res.json({ ok: true });
  }),
);
