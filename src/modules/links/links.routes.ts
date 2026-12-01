import { Router } from "express";
import QRCode from "qrcode";
import { z } from "zod";
import * as LinksService from "./links.service";
import { paginationQuerySchema, param } from "../../lib/http";
import { authenticate } from "../../middleware/authenticate";

const createLinkSchema = z.object({
  noteId: z.string().uuid("Invalid note ID"),
  passphrase: z.string().min(4, "Link passphrase must be at least 4 characters").max(128).optional(),
  expiresAt: z.coerce.date().optional().refine((d) => !d || d.getTime() > Date.now(), {
    message: "Expiration date must be in the future",
  }),
  maxReads: z.number().int().min(1, "Max reads must be at least 1").max(1_000_000).optional(),
  webhookId: z.string().uuid("Invalid webhook ID").optional(),
});

const router = Router();
router.use(authenticate);

router.post("/", async (req, res) => {
  res.status(201).json(await LinksService.createLink(req.user!.id, createLinkSchema.parse(req.body)));
});

router.get("/", async (req, res) => {
  const { page, limit } = paginationQuerySchema.parse(req.query);
  res.json({ data: await LinksService.listLinks(req.user!.id, page, limit), page, limit });
});

router.get("/:id", async (req, res) => {
  res.json(await LinksService.getLink(param(req.params.id), req.user!.id));
});

router.get("/:id/analytics", async (req, res) => {
  res.json(await LinksService.getLinkAnalytics(param(req.params.id), req.user!.id));
});

router.get("/:id/qr", async (req, res) => {
  const link = await LinksService.getLink(param(req.params.id), req.user!.id);
  const origin = process.env.APP_URL || `${req.protocol}://${req.get("host")}`;
  const svg = await QRCode.toString(new URL(`/share/${link.slug}`, origin).href, { type: "svg", margin: 4, width: 240 });
  res.type("image/svg+xml").send(svg);
});

router.delete("/:id", async (req, res) => {
  await LinksService.deleteLink(param(req.params.id), req.user!.id);
  res.status(204).send();
});

export default router;
