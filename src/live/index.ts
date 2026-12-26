import type { Express } from "express";
import { learnRouter } from "../learn/learnerRoutes.js";
import { liveRouter } from "./learnerRoutes.js";
import { supportRouter } from "../support/learnerRoutes.js";
import { teacherDoubtsRouter } from "../support/teacherRoutes.js";
import { teachRouter } from "./teacherRoutes.js";

/**
 * Self-contained live-class module. Mount after `express.json()` and before the per-IP limiter:
 * a full class behind one mobile-carrier IP would exhaust that limit. It rate-limits per user.
 */
export function registerLiveModule(app: Express): void {
  app.use("/api/live", liveRouter);
  app.use("/api/learn", learnRouter);
  app.use("/api/teach/doubts", teacherDoubtsRouter);
  app.use("/api/teach", teachRouter);
  app.use("/api/support", supportRouter);
}
