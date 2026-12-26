import mongoose, { Schema } from "mongoose";

/**
 * Sales follow-up for leads, kept apart from the booking records so the public booking flow is untouched.
 * A lead is a demo booking (`book_demo`, any payment state) or an "I'm interested" sign-up (`interest`).
 */
export const LEAD_KINDS = ["book_demo", "interest"] as const;
export type LeadKind = (typeof LEAD_KINDS)[number];

export const CALL_STATUSES = ["new", "no_answer", "call_back", "interested", "converted", "not_interested"] as const;
export type CallStatus = (typeof CALL_STATUSES)[number];

/** Current call state of one lead. Missing means "new". */
const leadStateSchema = new Schema(
  {
    kind: { type: String, enum: LEAD_KINDS, required: true },
    ref: { type: Schema.Types.ObjectId, required: true },
    phoneE164: { type: String, required: true, trim: true, index: true },
    callStatus: { type: String, enum: CALL_STATUSES, default: "new", index: true },
    nextFollowUpAt: { type: Date, default: null, index: true },
    lastContactedAt: { type: Date, default: null },
    lastNote: { type: String, default: "", maxlength: 2000 },
    /** Calls logged with an outcome. */
    attempts: { type: Number, default: 0, min: 0 },
    updatedBy: { type: Schema.Types.ObjectId, ref: "Admin", default: null },
  },
  { timestamps: true },
);
leadStateSchema.index({ kind: 1, ref: 1 }, { unique: true });

export const LeadState = mongoose.model("LeadState", leadStateSchema);

/** Append-only history: every call outcome, note and follow-up change, with who did it. */
const leadActivitySchema = new Schema(
  {
    kind: { type: String, enum: LEAD_KINDS, required: true },
    ref: { type: Schema.Types.ObjectId, required: true },
    phoneE164: { type: String, required: true, trim: true },
    admin: { type: Schema.Types.ObjectId, ref: "Admin", required: true },
    adminEmail: { type: String, default: "", trim: true },
    previousStatus: { type: String, enum: CALL_STATUSES, default: null },
    callStatus: { type: String, enum: CALL_STATUSES, default: null },
    note: { type: String, default: "", trim: true, maxlength: 2000 },
    nextFollowUpAt: { type: Date, default: null },
  },
  { timestamps: true },
);
leadActivitySchema.index({ kind: 1, ref: 1, createdAt: -1 });
leadActivitySchema.index({ phoneE164: 1, createdAt: -1 });

export const LeadActivity = mongoose.model("LeadActivity", leadActivitySchema);
