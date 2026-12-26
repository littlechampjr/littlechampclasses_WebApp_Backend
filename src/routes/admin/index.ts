import { Router } from "express";
import { adminLearnRouter } from "../../learn/adminRoutes.js";
import { adminLiveRouter } from "../../live/adminRoutes.js";
import { adminSupportRouter } from "../../support/adminRoutes.js";
import { adminAssignmentsRouter } from "./assignments.js";
import { adminAuthRouter } from "./auth.js";
import { adminCoursesRouter } from "./courses.js";
import { adminDashboardRouter } from "./dashboard.js";
import { adminFaqsRouter } from "./faqs.js";
import { adminFeedbackRouter } from "./feedback.js";
import { adminLeadsRouter } from "./leads.js";
import {
  adminBatchRootRouter,
  adminScheduleRouter,
  adminSessionsRouter,
} from "./schedule.js";
import { adminStudentsRouter } from "./students.js";
import { adminTeachersRouter } from "./teachers.js";
import { adminTestsRouter } from "./tests.js";
import { adminUploadsRouter } from "./uploads.js";

export const adminRouter = Router();

// Before the routers below: some of them are mounted at the root.
adminRouter.use("/live", adminLiveRouter);
adminRouter.use("/learn", adminLearnRouter);
adminRouter.use("/support", adminSupportRouter);
adminRouter.use("/students", adminStudentsRouter);
adminRouter.use("/leads", adminLeadsRouter);

adminRouter.use("/auth", adminAuthRouter);
adminRouter.use(adminDashboardRouter);
adminRouter.use("/courses", adminCoursesRouter);
adminRouter.use("/courses/:courseId/batches", adminScheduleRouter);
adminRouter.use("/", adminBatchRootRouter);
adminRouter.use("/batches/:batchId/sessions", adminSessionsRouter);
adminRouter.use("/teachers", adminTeachersRouter);
adminRouter.use("/faqs", adminFaqsRouter);
adminRouter.use("/feedback", adminFeedbackRouter);
adminRouter.use("/tests", adminTestsRouter);
adminRouter.use("/assignments", adminAssignmentsRouter);
adminRouter.use("/uploads", adminUploadsRouter);
