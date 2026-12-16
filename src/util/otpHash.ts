import { createHash, randomInt } from "crypto";
import { env } from "../env.js";

export function hashOtpCode(code: string): string {
  return createHash("sha256").update(`${env.otpPepper}:${code.trim()}`).digest("hex");
}

export function generateNumericOtp(length = 6): string {
  return String(randomInt(10 ** (length - 1), 10 ** length));
}
