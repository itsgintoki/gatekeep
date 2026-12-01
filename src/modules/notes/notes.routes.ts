import { Router } from "express";
import { z } from "zod";
import * as NotesService from "./notes.service";
import { paginationQuerySchema, param } from "../../lib/http";
import { authenticate } from "../../middleware/authenticate";
import { upload } from "../../middleware/upload";

const createNoteSchema = z.object({
  title: z.string().trim().min(1, "Title is required").max(255),
  content: z.string().trim().min(1, "Content is required").max(50000),
  passphrase: z.string().min(4, "Passphrase must be at least 4 characters").max(128).optional(),
});

const updateNoteSchema = z
  .object({
    title: z.string().trim().min(1).max(255).optional(),
    content: z.string().trim().min(1).max(50000).optional(),
    isPinned: z.boolean().optional(),
    currentPassphrase: z.string().min(1).max(128).optional(),
    newPassphrase: z.string().min(4, "New passphrase must be at least 4 characters").max(128).nullable().optional(),
  })
  .refine(
    (d) => d.title !== undefined || d.content !== undefined || d.newPassphrase !== undefined || d.isPinned !== undefined,
    { message: "At least one update must be provided" }
  );

const decryptNoteSchema = z.object({ passphrase: z.string().min(1, "Passphrase is required") });
const listNotesQuerySchema = paginationQuerySchema.extend({ search: z.string().trim().max(255).default("") });

const router = Router();
router.use(authenticate);

router.post("/", async (req, res) => {
  res.status(201).json(await NotesService.createNote(req.user!.id, createNoteSchema.parse(req.body)));
});

router.get("/", async (req, res) => {
  const { page, limit, search } = listNotesQuerySchema.parse(req.query);
  res.json({ data: await NotesService.listNotes(req.user!.id, page, limit, search), page, limit });
});

router.get("/:id", async (req, res) => {
  res.json(await NotesService.getNote(param(req.params.id), req.user!.id));
});

router.post("/:id/decrypt", async (req, res) => {
  const { passphrase } = decryptNoteSchema.parse(req.body);
  res.json(await NotesService.decryptNote(param(req.params.id), req.user!.id, passphrase));
});

router.patch("/:id", async (req, res) => {
  res.json(await NotesService.updateNote(param(req.params.id), req.user!.id, updateNoteSchema.parse(req.body)));
});

router.delete("/:id", async (req, res) => {
  await NotesService.deleteNote(param(req.params.id), req.user!.id);
  res.status(204).send();
});

router.post("/:id/attachments", upload.single("file"), async (req, res) => {
  if (!req.file) {
    res.status(400).json({ message: "No file provided" });
    return;
  }
  res.status(201).json(await NotesService.uploadAttachment(param(req.params.id), req.user!.id, req.file));
});

router.delete("/:id/attachments/:attachmentId", async (req, res) => {
  await NotesService.deleteAttachment(param(req.params.id), param(req.params.attachmentId), req.user!.id);
  res.status(204).send();
});

export default router;
