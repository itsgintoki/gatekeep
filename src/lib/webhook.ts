import crypto from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db } from "../db/index";
import { webhookDeliveries, webhooks } from "../db/schema";
import { postWebhook } from "./webhookHttp";

export type WebhookEvent = "link.accessed" | "link.burned";
export interface WebhookPayload extends Record<string, unknown> { event: WebhookEvent; timestamp: string; data: Record<string, unknown> }
interface ClaimedDelivery extends Record<string, unknown> { id: string; webhookId: string; event: WebhookEvent; payload: WebhookPayload; attempts: number }

export const MAX_DELIVERY_ATTEMPTS = 5;
export const generateWebhookSecret = () => "gk_sec_" + crypto.randomBytes(32).toString("hex");
export const signWebhookPayload = (payload: string, secret: string) => `sha256=${crypto.createHmac("sha256", secret).update(payload).digest("hex")}`;
export const computeRetryDelayMs = (attempts: number) => Math.min(60_000, 500 * 2 ** Math.max(0, attempts - 1));

async function claimWebhookDeliveries(limit: number): Promise<ClaimedDelivery[]> {
  await db.execute(sql`
    UPDATE webhook_deliveries
    SET failed_at = NOW(), locked_at = NULL, last_error = COALESCE(last_error, 'Worker timed out on final attempt')
    WHERE delivered_at IS NULL AND failed_at IS NULL AND attempts >= ${MAX_DELIVERY_ATTEMPTS} AND locked_at < NOW() - INTERVAL '5 minutes'
  `);

  const result = await db.execute<ClaimedDelivery>(sql`
    WITH candidates AS (
      SELECT id FROM webhook_deliveries
      WHERE delivered_at IS NULL AND failed_at IS NULL AND attempts < ${MAX_DELIVERY_ATTEMPTS}
        AND next_attempt_at <= NOW() AND (locked_at IS NULL OR locked_at < NOW() - INTERVAL '5 minutes')
      ORDER BY next_attempt_at FOR UPDATE SKIP LOCKED LIMIT ${limit}
    )
    UPDATE webhook_deliveries AS d SET locked_at = NOW(), attempts = d.attempts + 1
    FROM candidates WHERE d.id = candidates.id
    RETURNING d.id, d.webhook_id AS "webhookId", d.event, d.payload, d.attempts
  `);
  return result.rows;
}

async function deliverClaimedWebhook(delivery: ClaimedDelivery): Promise<void> {
  try {
    const webhook = await db.query.webhooks.findFirst({ where: eq(webhooks.id, delivery.webhookId), columns: { url: true, secret: true } });
    if (!webhook) throw new Error("Webhook no longer exists");

    const body = JSON.stringify(delivery.payload);
    const status = await postWebhook(webhook.url, body, {
      "Content-Type": "application/json",
      "X-GateKeep-Signature-256": signWebhookPayload(body, webhook.secret),
      "X-GateKeep-Event": delivery.event,
      "User-Agent": "GateKeep-Webhook-Dispatcher/1.0",
    });
    if (status < 200 || status >= 300) throw new Error(`Webhook returned HTTP ${status}`);

    await db.update(webhookDeliveries).set({ deliveredAt: new Date(), lockedAt: null, lastError: null }).where(eq(webhookDeliveries.id, delivery.id));
  } catch (error: unknown) {
    const lastError = (error instanceof Error ? error.message : String(error)).slice(0, 1_000);
    const set = delivery.attempts >= MAX_DELIVERY_ATTEMPTS
      ? { failedAt: new Date(), lockedAt: null, lastError }
      : { nextAttemptAt: new Date(Date.now() + computeRetryDelayMs(delivery.attempts)), lockedAt: null, lastError };
    await db.update(webhookDeliveries).set(set).where(eq(webhookDeliveries.id, delivery.id));
  }
}

export async function processWebhookDeliveries(limit = 20): Promise<number> {
  const deliveries = await claimWebhookDeliveries(limit);
  await Promise.all(deliveries.map(deliverClaimedWebhook));
  return deliveries.length;
}
