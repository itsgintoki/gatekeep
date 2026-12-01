import argon2 from "argon2";
import { and, eq, sql } from "drizzle-orm";
import { db } from "../../db/index";
import { accessLogs, links, webhookDeliveries, type Link } from "../../db/schema";
import { decryptText } from "../../lib/crypto";
import { httpError, signAttachments } from "../../lib/http";
import { parseUserAgent } from "../../lib/userAgent";
import type { WebhookEvent } from "../../lib/webhook";

interface AccessContext { ip: string; userAgent?: string; referrer?: string }
interface AvailableLink extends Link {
  note: {
    title: string; content: string; isEncrypted: boolean; deletedAt: Date | null;
    attachments: Array<{ id: string; storagePath: string; originalName: string; mimeType: string; sizeBytes: number }>;
  };
}
export interface LinkInspection { slug: string; requiresPassphrase: boolean; isEncrypted?: true }
export type ResolveResult =
  | { requiresPassphrase: true; slug: string }
  | { requiresPassphrase: false; title: string; content: string; isEncrypted: boolean; isBurned: boolean; readsCount: number; maxReads: number | null; attachments: Array<{ id: string; url: string; originalName: string; mimeType: string; sizeBytes: number }> };

async function loadAvailableLink(slug: string): Promise<AvailableLink> {
  const link = await db.query.links.findFirst({
    where: eq(links.slug, slug),
    with: {
      note: {
        with: { attachments: { columns: { id: true, storagePath: true, originalName: true, mimeType: true, sizeBytes: true } } },
        columns: { title: true, content: true, isEncrypted: true, deletedAt: true },
      },
    },
  });
  if (!link || !link.note || link.note.deletedAt !== null) throw httpError(404, "Link not found");
  if (link.isBurned) throw httpError(410, "This link has been burned and is no longer accessible");
  if (link.expiresAt && link.expiresAt.getTime() <= Date.now()) {
    await db.update(links).set({ isBurned: true }).where(and(eq(links.id, link.id), eq(links.isBurned, false)));
    throw httpError(410, "This link has expired");
  }
  return { ...link, note: link.note };
}

function extractReferrerHost(referrer: string | undefined): string | null {
  if (!referrer) return null;
  try { return new URL(referrer).hostname || referrer.slice(0, 255); }
  catch { return referrer.slice(0, 255); }
}

const delivery = (webhookId: string, event: WebhookEvent, data: Record<string, unknown>) =>
  ({ webhookId, event, payload: { event, timestamp: new Date().toISOString(), data } });

async function consumeLink(link: AvailableLink, ctx: AccessContext) {
  const ua = parseUserAgent(ctx.userAgent);
  return db.transaction(async (tx) => {
    const [updated] = await tx
      .update(links)
      .set({
        readsCount: sql`${links.readsCount} + 1`,
        isBurned: sql`CASE WHEN ${links.maxReads} IS NOT NULL AND ${links.readsCount} + 1 >= ${links.maxReads} THEN true ELSE ${links.isBurned} END`,
      })
      .where(and(
        eq(links.id, link.id),
        eq(links.isBurned, false),
        sql`(${links.expiresAt} IS NULL OR ${links.expiresAt} > NOW())`,
        sql`(${links.maxReads} IS NULL OR ${links.readsCount} < ${links.maxReads})`,
        sql`EXISTS (SELECT 1 FROM notes WHERE notes.id = ${links.noteId} AND notes.deleted_at IS NULL)`
      ))
      .returning();

    if (!updated) throw httpError(410, "This link is no longer accessible");

    await tx.insert(accessLogs).values({
      linkId: link.id, ip: ctx.ip, userAgent: ctx.userAgent ?? null, referrer: ctx.referrer ?? null,
      browser: ua.browser, os: ua.os, device: ua.device, referrerHost: extractReferrerHost(ctx.referrer),
    });

    if (link.webhookId) {
      const deliveries = [delivery(link.webhookId, "link.accessed", {
        linkId: link.id, slug: link.slug, readsCount: updated.readsCount, maxReads: updated.maxReads,
        ip: ctx.ip, userAgent: ctx.userAgent, referrer: ctx.referrer,
      })];
      if (updated.isBurned) {
        deliveries.push(delivery(link.webhookId, "link.burned", { linkId: link.id, slug: link.slug, totalReads: updated.readsCount }));
      }
      await tx.insert(webhookDeliveries).values(deliveries);
    }
    return updated;
  });
}

export async function inspectLink(slug: string): Promise<LinkInspection> {
  const link = await loadAvailableLink(slug);
  return { slug: link.slug, requiresPassphrase: Boolean(link.passphraseHash), ...(link.note.isEncrypted ? { isEncrypted: true as const } : {}) };
}

export async function resolveLink(slug: string, passphrase: string | undefined, ctx: AccessContext, notePassphrase?: string): Promise<ResolveResult> {
  const link = await loadAvailableLink(slug);
  if (link.passphraseHash) {
    if (!passphrase) return { requiresPassphrase: true, slug };
    if (!(await argon2.verify(link.passphraseHash, passphrase))) throw httpError(401, "Invalid passphrase");
  }

  const decrypt = link.note.isEncrypted && notePassphrase !== undefined;
  const content = decrypt ? decryptText(link.note.content, notePassphrase) : link.note.content;
  const attachments = await signAttachments(link.note.attachments);
  const updated = await consumeLink(link, ctx);

  return {
    requiresPassphrase: false, title: link.note.title, content, isEncrypted: link.note.isEncrypted && !decrypt,
    isBurned: updated.isBurned, readsCount: updated.readsCount, maxReads: updated.maxReads, attachments,
  };
}
