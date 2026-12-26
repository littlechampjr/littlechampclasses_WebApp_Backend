import mongoose, { Schema } from "mongoose";

const oid = Schema.Types.ObjectId;

/** Live state for one ClassSession. Kept apart so the scheduling schema is untouched. */
const liveClassSchema = new Schema(
  {
    session: { type: oid, ref: "ClassSession", required: true, unique: true },
    /** User id of whoever is hosting. Null until the class is started. */
    teacher: { type: oid, ref: "User", default: null, index: true },
    status: { type: String, enum: ["scheduled", "live", "ended"], default: "scheduled" },
    startedAt: { type: Date, default: null },
    endedAt: { type: Date, default: null },
    chatEnabled: { type: Boolean, default: true },
    removedUsers: { type: [oid], default: [] },
    recordingUrl: { type: String, default: "" },
    attachments: {
      type: [new Schema({ title: String, url: String }, { _id: false })],
      default: [],
    },
  },
  { timestamps: true },
);
export const LiveClass = mongoose.model("LiveClass", liveClassSchema);
export type LiveClassDoc = mongoose.InferSchemaType<typeof liveClassSchema> & { _id: mongoose.Types.ObjectId };

const messageSchema = new Schema(
  {
    session: { type: oid, required: true },
    user: { type: oid, required: true },
    name: { type: String, required: true },
    role: { type: String, enum: ["teacher", "student"], required: true },
    text: { type: String, required: true, maxlength: 300 },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true },
);
messageSchema.index({ session: 1, createdAt: -1 });
export const LiveMessage = mongoose.model("LiveMessage", messageSchema);

const handSchema = new Schema(
  {
    session: { type: oid, required: true },
    user: { type: oid, required: true },
    name: { type: String, required: true },
    status: { type: String, enum: ["raised", "speaking", "lowered"], required: true },
    raisedAt: { type: Date, required: true },
    /** Times the teacher brought this child on stage in this class (report card). */
    stageCount: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true },
);
handSchema.index({ session: 1, user: 1 }, { unique: true });
export const LiveHand = mongoose.model("LiveHand", handSchema);

const pollSchema = new Schema(
  {
    session: { type: oid, required: true, index: true },
    question: { type: String, default: "", maxlength: 500 },
    options: { type: [String], required: true },
    correctIndex: { type: Number, required: true },
    durationSec: { type: Number, required: true },
    startedAt: { type: Date, required: true },
    /** Polls close by clock, not by timer, so this works on serverless hosts too. */
    endsAt: { type: Date, required: true },
  },
  { timestamps: true },
);
export const LivePoll = mongoose.model("LivePoll", pollSchema);
export type LivePollDoc = mongoose.InferSchemaType<typeof pollSchema> & { _id: mongoose.Types.ObjectId };

const answerSchema = new Schema(
  {
    session: { type: oid, required: true },
    poll: { type: oid, required: true },
    user: { type: oid, required: true },
    name: { type: String, required: true },
    optionIndex: { type: Number, required: true },
    correct: { type: Boolean, required: true },
    timeMs: { type: Number, required: true },
  },
  { timestamps: true },
);
answerSchema.index({ poll: 1, user: 1 }, { unique: true });
answerSchema.index({ session: 1, user: 1 });
answerSchema.index({ user: 1 });
export const LivePollAnswer = mongoose.model("LivePollAnswer", answerSchema);

const attendanceSchema = new Schema(
  {
    session: { type: oid, required: true },
    user: { type: oid, ref: "User", required: true, index: true },
    firstJoinedAt: { type: Date, required: true },
    lastSeenAt: { type: Date, required: true },
    secondsPresent: { type: Number, default: 0 },
    rating: { type: Number, min: 1, max: 5, default: null },
  },
  { timestamps: true },
);
attendanceSchema.index({ session: 1, user: 1 }, { unique: true });
export const LiveAttendance = mongoose.model("LiveAttendance", attendanceSchema);
