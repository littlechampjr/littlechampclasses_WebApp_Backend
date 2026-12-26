import { LearningDay } from "../learn/models.js";
import { LiveAttendance, LiveHand, LiveMessage, LivePollAnswer } from "../live/models.js";
import { BookDemoEnrollment } from "../models/BookDemoEnrollment.js";
import { Enrollment } from "../models/Enrollment.js";
import { Feedback } from "../models/Feedback.js";
import { OtpChallenge } from "../models/OtpChallenge.js";
import { TestAttempt } from "../models/TestAttempt.js";
import { User } from "../models/User.js";
import { Doubt, ParentMeeting } from "../support/models.js";

/**
 * Removes a child's profile and everything they did. Payment records (CoursePurchase and paid demo
 * bookings) stay, because the business has to account for the money.
 */
export async function deleteLearner(userId: string): Promise<void> {
  const user = await User.findById(userId).lean();
  if (!user) return;
  const mine = { user: user._id };
  await Promise.all([
    Enrollment.deleteMany(mine),
    LiveAttendance.deleteMany(mine),
    LiveHand.deleteMany(mine),
    LiveMessage.deleteMany(mine),
    LivePollAnswer.deleteMany(mine),
    TestAttempt.deleteMany(mine),
    Doubt.deleteMany(mine),
    ParentMeeting.updateMany(mine, { $set: { user: null } }),
    Feedback.deleteMany(mine),
    LearningDay.deleteMany(mine),
    OtpChallenge.deleteMany({ phoneE164: user.phoneE164 }),
    BookDemoEnrollment.deleteMany({ phoneE164: user.phoneE164, status: { $ne: "paid" } }),
  ]);
  // Last, so a failure above can be retried by the same signed-in user.
  await User.deleteOne({ _id: user._id });
}
