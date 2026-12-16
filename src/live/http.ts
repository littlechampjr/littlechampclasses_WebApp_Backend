import type { NextFunction, Request, RequestHandler, Response } from "express";
import { rateLimit } from "../compat/vendorMiddleware.js";
import { Teacher } from "../models/Teacher.js";
import { User } from "../models/User.js";
import { LiveNotConfiguredError } from "./config.js";
import { HttpError } from "./service.js";

/** Runs a handler and turns HttpError into a JSON response. */
export function handle(fn: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch((err: unknown) => {
      if (err instanceof HttpError) res.status(err.status).json({ error: err.message });
      else if (err instanceof LiveNotConfiguredError) res.status(503).json({ error: err.message });
      else next(err);
    });
  };
}

/** Per learner, not per IP: many Indian mobile users share one carrier IP. Use after `requireAuth`. */
export function perUserLimit(limit: number, windowMs: number): RequestHandler {
  return rateLimit({
    windowMs,
    limit,
    keyGenerator: (req: Request) => req.userId ?? "anonymous",
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "You are going too fast. Please wait a moment." },
  });
}

export async function currentUser(req: Request) {
  const user = await User.findById(req.userId).lean();
  if (!user) throw new HttpError(401, "Please sign in again.");
  return user;
}

/** Studio access is an active teacher in the admin panel who has this mobile number. */
export async function findTeacher(phoneE164: string) {
  return Teacher.findOne({ phoneE164, isActive: true }).lean();
}
