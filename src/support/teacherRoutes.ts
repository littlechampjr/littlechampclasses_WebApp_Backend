import { Router } from "express";
import { handle, perUserLimit } from "../live/http.js";
import { requireScope } from "../teach/scope.js";
import { requireAuth } from "../middleware/auth.js";
import { answerDoubt, doubtQueue } from "./doubts.js";

export const teacherDoubtsRouter = Router();
teacherDoubtsRouter.use(requireAuth, perUserLimit(120, 60_000));

teacherDoubtsRouter.get(
  "/",
  handle(async (req, res) => {
    const scope = await requireScope(req);
    res.json({ doubts: await doubtQueue(req.query.answered === "1", scope.batchIds) });
  }),
);

teacherDoubtsRouter.post(
  "/:id/answer",
  handle(async (req, res) => {
    const scope = await requireScope(req);
    await answerDoubt(req.params.id, req.body, scope.me.name, scope.batchIds);
    res.json({ ok: true });
  }),
);
