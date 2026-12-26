import { randomUUID } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { handle } from "../live/http.js";
import { HttpError } from "../live/service.js";
import { presignPutUpload } from "../services/s3Presign.js";
import { requireTeacher } from "./scope.js";

export const teachUploadsRouter = Router();

export const MAX_NOTES_BYTES = 25 * 1024 * 1024;

/** Class notes and homework sheets: PDFs, pictures and slides only. */
const EXT: Record<string, string> = {
  "application/pdf": "pdf",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
};

const body = z.object({
  fileName: z.string().trim().min(1).max(200),
  contentType: z.string().trim().max(200),
  size: z.number().int().min(1),
});

teachUploadsRouter.post(
  "/presign",
  handle(async (req, res) => {
    const me = await requireTeacher(req);
    const parsed = body.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "Send the file name, type and size");
    const ext = EXT[parsed.data.contentType];
    if (!ext) throw new HttpError(400, "Upload a PDF, a picture (PNG, JPG, WebP) or a PowerPoint (.pptx)");
    if (parsed.data.size > MAX_NOTES_BYTES) throw new HttpError(400, "Files can be up to 25 MB");
    const base =
      parsed.data.fileName
        .replace(/\.[^.]*$/, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 60) || "notes";
    const month = new Date().toISOString().slice(0, 7);
    const result = await presignPutUpload({
      keySuffix: `class-notes/${me.teacherId}/${month}/${randomUUID().slice(0, 8)}-${base}.${ext}`,
      contentType: parsed.data.contentType,
    });
    if (!result.ok) throw new HttpError(503, "File uploads are not set up yet. Paste a link instead.");
    res.json({ ...result, maxBytes: MAX_NOTES_BYTES });
  }),
);
