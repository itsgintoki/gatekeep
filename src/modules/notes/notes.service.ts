import { and, desc, eq, ilike, isNull, sql } from "drizzle-orm";
import { db } from "../../db/index";
import { attachments, links, notes } from "../../db/schema";
import { decryptText, encryptText } from "../../lib/crypto";
import { httpError, signAttachments } from "../../lib/http";
import { prepareNoteContent, type NoteContentUpdate } from "../../lib/noteContent";
import { createSignedUrl, createStoragePath, deleteAsset, deleteAssets, uploadBuffer } from "../../lib/storage";

async function requireOwnedNote(noteId: string, userId: string) {
  const note = await db.query.notes.findFirst({
    where: and(eq(notes.id, noteId), eq(notes.userId, userId), isNull(notes.deletedAt)),
    columns: { id: true },
  });
  if (!note) throw httpError(404, "Note not found");
}

export async function createNote(userId: string, data: { title: string; content: string; passphrase?: string }) {
  const content = data.passphrase ? encryptText(data.content, data.passphrase) : data.content;
  const [note] = await db.insert(notes).values({ userId, title: data.title, content, isEncrypted: Boolean(data.passphrase) }).returning();
  return note;
}

export async function listNotes(userId: string, page: number, limit: number, search = "") {
  return db
    .select({
      id: notes.id, title: notes.title, isEncrypted: notes.isEncrypted, isPinned: notes.isPinned,
      updatedAt: notes.updatedAt, createdAt: notes.createdAt,
      attachmentCount: sql<number>`(SELECT count(*)::int FROM ${attachments} WHERE ${attachments.noteId} = ${notes.id})`,
      totalReads: sql<number>`COALESCE((SELECT sum(${links.readsCount})::int FROM ${links} WHERE ${links.noteId} = ${notes.id}), 0)`,
    })
    .from(notes)
    .where(and(eq(notes.userId, userId), isNull(notes.deletedAt), search ? ilike(notes.title, `%${search.replace(/[%_\\]/g, "\\$&")}%`) : undefined))
    .orderBy(desc(notes.isPinned), desc(notes.createdAt), desc(notes.id))
    .limit(limit)
    .offset((page - 1) * limit);
}

export async function getNote(noteId: string, userId: string) {
  const note = await db.query.notes.findFirst({
    where: and(eq(notes.id, noteId), eq(notes.userId, userId), isNull(notes.deletedAt)),
    with: { attachments: true, links: { columns: { id: true, slug: true, readsCount: true, isBurned: true, expiresAt: true, maxReads: true } } },
  });
  if (!note) throw httpError(404, "Note not found");
  return { ...note, attachments: await signAttachments(note.attachments) };
}

export async function decryptNote(noteId: string, userId: string, passphrase: string) {
  const note = await getNote(noteId, userId);
  return note.isEncrypted ? { ...note, content: decryptText(note.content, passphrase) } : note;
}

export async function updateNote(noteId: string, userId: string, data: NoteContentUpdate & { title?: string; isPinned?: boolean }) {
  const existing = await db.query.notes.findFirst({
    where: and(eq(notes.id, noteId), eq(notes.userId, userId), isNull(notes.deletedAt)),
  });
  if (!existing) throw httpError(404, "Note not found");

  const contentUpdate = data.content !== undefined || data.newPassphrase !== undefined ? prepareNoteContent(existing, data) : {};
  const [updated] = await db
    .update(notes)
    .set({ title: data.title, ...contentUpdate, isPinned: data.isPinned, updatedAt: new Date() })
    .where(and(eq(notes.id, noteId), eq(notes.userId, userId), isNull(notes.deletedAt)))
    .returning();
  return updated;
}

export async function deleteNote(noteId: string, userId: string) {
  const note = await db.query.notes.findFirst({
    where: and(eq(notes.id, noteId), eq(notes.userId, userId), isNull(notes.deletedAt)),
    with: { attachments: { columns: { storagePath: true, id: true } } },
  });
  if (!note) throw httpError(404, "Note not found");

  await deleteAssets(note.attachments.map((a) => a.storagePath));
  await db.transaction(async (tx) => {
    if (note.attachments.length > 0) await tx.delete(attachments).where(eq(attachments.noteId, noteId));
    await tx.update(notes).set({ deletedAt: new Date() }).where(eq(notes.id, noteId));
  });
}

export async function uploadAttachment(noteId: string, userId: string, file: Express.Multer.File) {
  await requireOwnedNote(noteId, userId);
  const storagePath = createStoragePath(userId, noteId);
  await uploadBuffer(storagePath, file.buffer, file.mimetype);

  try {
    const url = await createSignedUrl(storagePath);
    const [attachment] = await db
      .insert(attachments)
      .values({ noteId, storagePath, originalName: file.originalname.slice(0, 255), mimeType: file.mimetype, sizeBytes: file.size })
      .returning();
    const { storagePath: _storagePath, ...response } = attachment;
    return { ...response, url };
  } catch (error) {
    try { await deleteAsset(storagePath); } catch (e) { console.error("Failed to clean up uploaded asset after database error:", e); }
    throw error;
  }
}

export async function deleteAttachment(noteId: string, attachmentId: string, userId: string) {
  await requireOwnedNote(noteId, userId);
  const attachment = await db.query.attachments.findFirst({
    where: and(eq(attachments.id, attachmentId), eq(attachments.noteId, noteId)),
  });
  if (!attachment) throw httpError(404, "Attachment not found");
  await deleteAsset(attachment.storagePath);
  await db.delete(attachments).where(and(eq(attachments.id, attachmentId), eq(attachments.noteId, noteId)));
}
