import mongoose, { Schema } from "mongoose";

const oid = Schema.Types.ObjectId;

/** A question asked after class. Any teacher may answer it. */
const doubtSchema = new Schema(
  {
    user: { type: oid, ref: "User", required: true, index: true },
    batch: { type: oid, ref: "CourseBatch", required: true },
    subject: { type: String, required: true, trim: true, maxlength: 60 },
    text: { type: String, required: true, trim: true, maxlength: 1000 },
    answer: { type: String, default: "", trim: true, maxlength: 2000 },
    answeredBy: { type: String, default: "" },
    answeredAt: { type: Date, default: null },
  },
  { timestamps: true },
);
doubtSchema.index({ answeredAt: 1, createdAt: 1 });
export const Doubt = mongoose.model("Doubt", doubtSchema);

/** An announcement shown in the app. No batch means everyone. */
const noticeSchema = new Schema(
  {
    title: { type: String, required: true, trim: true, maxlength: 120 },
    body: { type: String, required: true, trim: true, maxlength: 2000 },
    batch: { type: oid, ref: "CourseBatch", default: null, index: true },
  },
  { timestamps: true },
);
export const Notice = mongoose.model("Notice", noticeSchema);

/** One parent-teacher meeting slot. Free until a parent takes it. */
const meetingSchema = new Schema(
  {
    batch: { type: oid, ref: "CourseBatch", required: true, index: true },
    teacherName: { type: String, required: true, trim: true, maxlength: 120 },
    startsAt: { type: Date, required: true, index: true },
    durationMinutes: { type: Number, required: true, min: 5, max: 120 },
    meetUrl: { type: String, required: true, trim: true, maxlength: 1000 },
    user: { type: oid, ref: "User", default: null, index: true },
  },
  { timestamps: true },
);
export const ParentMeeting = mongoose.model("ParentMeeting", meetingSchema);
