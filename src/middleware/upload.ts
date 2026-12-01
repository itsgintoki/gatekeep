import multer from "multer";
import { httpError } from "../lib/http";

const ALLOWED_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "video/mp4",
  "video/webm",
  "video/ogg",
  "video/quicktime",
]);

export const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 30 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_MIME_TYPES.has(file.mimetype)) cb(null, true);
    else cb(httpError(400, "File type not allowed. Use JPEG, PNG, GIF, WebP, PDF, Word, MP4, WebM, Ogg, or MOV."));
  },
});
