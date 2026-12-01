import { and, desc, eq } from "drizzle-orm";
import { db } from "../../db/index";
import { webhooks } from "../../db/schema";
import { httpError } from "../../lib/http";
import { generateWebhookSecret } from "../../lib/webhook";
import { assertSafeWebhookUrl } from "../../lib/webhookHttp";

export async function createWebhook(userId: string, data: { url: string }) {
  await assertSafeWebhookUrl(data.url);
  const [webhook] = await db
    .insert(webhooks)
    .values({ userId, url: data.url, secret: generateWebhookSecret() })
    .returning();
  return { id: webhook.id, url: webhook.url, secret: webhook.secret, createdAt: webhook.createdAt };
}

export async function listWebhooks(userId: string, page: number, limit: number) {
  return db.query.webhooks.findMany({
    where: eq(webhooks.userId, userId),
    orderBy: desc(webhooks.createdAt),
    limit,
    offset: (page - 1) * limit,
    columns: { id: true, url: true, createdAt: true },
  });
}

export async function getWebhook(webhookId: string, userId: string) {
  const webhook = await db.query.webhooks.findFirst({
    where: and(eq(webhooks.id, webhookId), eq(webhooks.userId, userId)),
  });
  if (!webhook) throw httpError(404, "Webhook not found");
  return { id: webhook.id, url: webhook.url, secret: webhook.secret, createdAt: webhook.createdAt };
}

export async function deleteWebhook(webhookId: string, userId: string) {
  const [deleted] = await db
    .delete(webhooks)
    .where(and(eq(webhooks.id, webhookId), eq(webhooks.userId, userId)))
    .returning({ id: webhooks.id });
  if (!deleted) throw httpError(404, "Webhook not found");
}
