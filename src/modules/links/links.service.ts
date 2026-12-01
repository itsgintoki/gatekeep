import argon2 from "argon2";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { db } from "../../db/index";
import { links, notes, webhooks } from "../../db/schema";
import { generateSlug } from "../../lib/base62";
import { ARGON2_OPTIONS, httpError } from "../../lib/http";
import { parseUserAgent } from "../../lib/userAgent";

export interface CreateLinkInput { noteId: string; passphrase?: string; expiresAt?: Date; maxReads?: number; webhookId?: string }
interface AggRow { grp: number; dt: string | null; br: string | null; os: string | null; dv: string | null; rf: string | null; cnt: number; uniq: number }
interface RecentRow { ip: string; userAgent: string | null; referrer: string | null; browser: string | null; os: string | null; device: string | null; accessedAt: string | Date }

const isUniqueViolation = (err: unknown) =>
  Boolean(err && typeof err === "object" && ((err as { code?: string }).code === "23505" || (err as { cause?: { code?: string } }).cause?.code === "23505"));

function formatLink<T extends { id: string; noteId: string; slug: string; passphraseHash: string | null; expiresAt: Date | null; maxReads: number | null; readsCount: number; isBurned: boolean; webhookId: string | null; createdAt: Date }, E extends Record<string, unknown> = Record<string, never>>(link: T, extra?: E) {
  return { id: link.id, noteId: link.noteId, ...extra, slug: link.slug, hasPassphrase: Boolean(link.passphraseHash), expiresAt: link.expiresAt, maxReads: link.maxReads, readsCount: link.readsCount, isBurned: link.isBurned, webhookId: link.webhookId, createdAt: link.createdAt };
}

async function requireOwnedLink(linkId: string, userId: string, requireLiveNote = true) {
  const link = await db.query.links.findFirst({
    where: eq(links.id, linkId),
    with: { note: { columns: { id: true, userId: true, title: true, isEncrypted: true, deletedAt: true } } },
  });
  if (!link || !link.note || link.note.userId !== userId || (requireLiveNote && link.note.deletedAt !== null)) throw httpError(404, "Link not found");
  return link;
}

export async function createLink(userId: string, data: CreateLinkInput) {
  const note = await db.query.notes.findFirst({ where: and(eq(notes.id, data.noteId), eq(notes.userId, userId), isNull(notes.deletedAt)), columns: { id: true } });
  if (!note) throw httpError(404, "Note not found");
  if (data.webhookId && !(await db.query.webhooks.findFirst({ where: and(eq(webhooks.id, data.webhookId), eq(webhooks.userId, userId)), columns: { id: true } }))) {
    throw httpError(404, "Webhook not found");
  }

  const passphraseHash = data.passphrase ? await argon2.hash(data.passphrase, ARGON2_OPTIONS) : null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const [link] = await db.insert(links).values({ noteId: data.noteId, slug: generateSlug(7), passphraseHash, expiresAt: data.expiresAt ?? null, maxReads: data.maxReads ?? null, webhookId: data.webhookId ?? null }).returning();
      return formatLink(link);
    } catch (err) {
      if (!isUniqueViolation(err) || attempt === 4) throw err;
    }
  }
  throw httpError(500, "Failed to generate unique link slug");
}

export async function listLinks(userId: string, page: number, limit: number) {
  const rows = await db
    .select({ id: links.id, noteId: links.noteId, noteTitle: notes.title, slug: links.slug, passphraseHash: links.passphraseHash, expiresAt: links.expiresAt, maxReads: links.maxReads, readsCount: links.readsCount, isBurned: links.isBurned, webhookId: links.webhookId, createdAt: links.createdAt })
    .from(links)
    .innerJoin(notes, eq(links.noteId, notes.id))
    .where(and(eq(notes.userId, userId), isNull(notes.deletedAt)))
    .orderBy(desc(links.createdAt))
    .limit(limit)
    .offset((page - 1) * limit);
  return rows.map((row) => formatLink(row, { noteTitle: row.noteTitle }));
}

export async function getLink(linkId: string, userId: string) {
  const link = await requireOwnedLink(linkId, userId);
  return formatLink(link, { noteTitle: link.note.title, isNoteEncrypted: link.note.isEncrypted });
}

export async function deleteLink(linkId: string, userId: string) {
  await requireOwnedLink(linkId, userId, false);
  await db.delete(links).where(eq(links.id, linkId));
}

export async function getLinkAnalytics(linkId: string, userId: string) {
  const link = await requireOwnedLink(linkId, userId);
  const { rows } = await db.execute<{ agg_rows: AggRow[] | null; recent_rows: RecentRow[] }>(sql`
    WITH scoped AS (
      SELECT ip, user_agent, referrer, browser, os, device, referrer_host, accessed_at FROM access_logs WHERE link_id = ${linkId}
    ),
    agg AS (
      SELECT
        GROUPING(to_char(accessed_at, 'YYYY-MM-DD'), COALESCE(browser, 'Unknown'), COALESCE(os, 'Unknown'), COALESCE(device, 'unknown'), COALESCE(referrer_host, 'Direct / None'))::int AS grp,
        to_char(accessed_at, 'YYYY-MM-DD') AS dt, COALESCE(browser, 'Unknown') AS br, COALESCE(os, 'Unknown') AS os, COALESCE(device, 'unknown') AS dv, COALESCE(referrer_host, 'Direct / None') AS rf,
        count(*)::int AS cnt, count(DISTINCT ip)::int AS uniq
      FROM scoped
      GROUP BY GROUPING SETS ((), (to_char(accessed_at, 'YYYY-MM-DD')), (COALESCE(browser, 'Unknown')), (COALESCE(os, 'Unknown')), (COALESCE(device, 'unknown')), (COALESCE(referrer_host, 'Direct / None')))
    ),
    recent AS (
      SELECT ip, user_agent AS "userAgent", referrer, browser, os, device, accessed_at AS "accessedAt" FROM scoped ORDER BY accessed_at DESC LIMIT 15
    )
    SELECT (SELECT json_agg(agg) FROM agg) AS agg_rows, (SELECT COALESCE(json_agg(recent), '[]'::json) FROM recent) AS recent_rows
  `);

  const row = rows[0];
  let totalClicks = 0, uniqueVisitors = 0;
  const clicksByDate: Record<string, number> = {}, browsers: Record<string, number> = {}, operatingSystems: Record<string, number> = {}, devices: Record<string, number> = {}, topReferrers: Record<string, number> = {};
  for (const r of row?.agg_rows ?? []) {
    if (r.grp === 31) { totalClicks = Number(r.cnt); uniqueVisitors = Number(r.uniq); }
    else if (r.grp === 15 && r.dt) clicksByDate[r.dt] = Number(r.cnt);
    else if (r.grp === 23 && r.br) browsers[r.br] = Number(r.cnt);
    else if (r.grp === 27 && r.os) operatingSystems[r.os] = Number(r.cnt);
    else if (r.grp === 29 && r.dv) devices[r.dv] = Number(r.cnt);
    else if (r.grp === 30 && r.rf) topReferrers[r.rf] = Number(r.cnt);
  }

  return {
    linkId: link.id, slug: link.slug, noteTitle: link.note.title,
    summary: { totalClicks, uniqueVisitors, isBurned: link.isBurned, readsCount: link.readsCount, maxReads: link.maxReads },
    breakdown: { clicksByDate, devices, browsers, operatingSystems, topReferrers },
    recentAccesses: (row?.recent_rows ?? []).map((log) => {
      const parsed = parseUserAgent(log.userAgent);
      return {
        ip: log.ip.includes(":") ? log.ip : log.ip.replace(/\.\d+$/, ".***"),
        browser: log.browser ?? parsed.browser, os: log.os ?? parsed.os, device: log.device ?? parsed.device,
        referrer: log.referrer ?? "Direct", accessedAt: log.accessedAt instanceof Date ? log.accessedAt : new Date(log.accessedAt),
      };
    }),
  };
}
