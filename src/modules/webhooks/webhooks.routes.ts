import { Router } from "express";
import { z } from "zod";
import * as WebhooksService from "./webhooks.service";
import { paginationQuerySchema, param } from "../../lib/http";
import { authenticate } from "../../middleware/authenticate";

const createWebhookSchema = z.object({
  url: z.string().url("Must be a valid HTTPS URL").refine((v) => new URL(v).protocol === "https:", "Webhook URL must use HTTPS"),
});

const router = Router();
router.use(authenticate);

router.post("/", async (req, res) => {
  res.status(201).json(await WebhooksService.createWebhook(req.user!.id, createWebhookSchema.parse(req.body)));
});

router.get("/", async (req, res) => {
  const { page, limit } = paginationQuerySchema.parse(req.query);
  res.json({ data: await WebhooksService.listWebhooks(req.user!.id, page, limit), page, limit });
});

router.get("/:id", async (req, res) => {
  res.json(await WebhooksService.getWebhook(param(req.params.id), req.user!.id));
});

router.delete("/:id", async (req, res) => {
  await WebhooksService.deleteWebhook(param(req.params.id), req.user!.id);
  res.status(204).send();
});

export default router;
