import { Router } from "express";
import { z } from "zod";
import * as ResolveService from "./resolve.service";
import { param } from "../../lib/http";

const accessLinkSchema = z.object({
  passphrase: z.string().min(1, "Passphrase cannot be empty").max(128).optional(),
  notePassphrase: z.string().min(1, "Note passphrase cannot be empty").max(128).optional(),
});

const router = Router();

router.get("/:slug", async (req, res) => {
  res.json(await ResolveService.inspectLink(param(req.params.slug)));
});

router.post("/:slug", async (req, res) => {
  const { passphrase, notePassphrase } = accessLinkSchema.parse(req.body);
  const ctx = {
    ip: (req.ip || "unknown").slice(0, 45),
    userAgent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : undefined,
    referrer: typeof req.headers["referer"] === "string" ? req.headers["referer"] : undefined,
  };
  res.json(await ResolveService.resolveLink(param(req.params.slug), passphrase, ctx, notePassphrase));
});

export default router;
