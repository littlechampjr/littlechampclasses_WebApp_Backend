import mongoose, { Schema } from "mongoose";

const oid = Schema.Types.ObjectId;

/**
 * Self-study time per child per calendar day (in the schedule time zone).
 * Live-class time comes from LiveAttendance and test time from TestAttempt, so this only holds what neither records.
 */
const learningDaySchema = new Schema(
  {
    user: { type: oid, ref: "User", required: true },
    ymd: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
    videoSeconds: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true },
);
learningDaySchema.index({ user: 1, ymd: 1 }, { unique: true });

export const LearningDay = mongoose.model("LearningDay", learningDaySchema);

export const FUN_VIDEO_KINDS = ["bite", "wonder"] as const;
export type FunVideoKind = (typeof FUN_VIDEO_KINDS)[number];

/**
 * Fun Zone videos, managed in the admin panel.
 * - bite: a 1–3 minute vertical clip ("Quick Bites").
 * - wonder: a short animated explainer, one a day ("Wonder of the Day").
 */
const funVideoSchema = new Schema(
  {
    kind: { type: String, enum: FUN_VIDEO_KINDS, required: true, index: true },
    title: { type: String, required: true, trim: true, maxlength: 200 },
    subject: { type: String, default: "", trim: true, maxlength: 80 },
    videoUrl: { type: String, required: true, trim: true, maxlength: 2048 },
    thumbnailUrl: { type: String, default: "", trim: true, maxlength: 2048 },
    durationSec: { type: Number, default: 0, min: 0 },
    /** Empty means every class. */
    grades: { type: [Number], default: [] },
    isActive: { type: Boolean, default: true, index: true },
    /** Hidden until this time, so a week of videos can be queued up. */
    publishAt: { type: Date, default: () => new Date(), index: true },
    sortOrder: { type: Number, default: 0 },
    views: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true },
);
funVideoSchema.index({ kind: 1, isActive: 1, publishAt: -1 });

export type FunVideoDoc = mongoose.InferSchemaType<typeof funVideoSchema> & { _id: mongoose.Types.ObjectId };
export const FunVideo = mongoose.model("FunVideo", funVideoSchema);
