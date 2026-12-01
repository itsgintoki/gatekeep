import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const BASELINE_REF = "40275a5";
const REPO_ROOT = path.resolve(__dirname, "..");

const FILES_TO_EXTRACT = [
  "src/lib/base62.ts",
  "src/lib/crypto.ts",
  "src/lib/noteContent.ts",
  "src/lib/userAgent.ts",
  "src/lib/webhook.ts",
  "src/lib/webhookHttp.ts",
  "src/middleware/rateLimiter.ts",
  "src/db/index.ts",
  "src/db/schema.ts",
];

function extractBaseline(dir: string) {
  symlinkSync(path.join(REPO_ROOT, "node_modules"), path.join(dir, "node_modules"), "dir");
  for (const rel of FILES_TO_EXTRACT) {
    const content = execFileSync("git", ["show", `${BASELINE_REF}:${rel}`], { cwd: REPO_ROOT, encoding: "utf8" });
    const outPath = path.join(dir, rel);
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, content);
  }
}

interface BenchResult {
  name: string;
  beforeOps: number;
  afterOps: number;
  speedup: number;
}

function measure(iters: number, fn: (i: number) => void): number {
  const warmup = Math.min(200, Math.max(10, Math.floor(iters / 10)));
  for (let i = 0; i < warmup; i++) fn(i);
  const start = performance.now();
  for (let i = 0; i < iters; i++) fn(i);
  const elapsedSec = Math.max(1e-6, (performance.now() - start) / 1000);
  return iters / elapsedSec;
}

async function measureAsync(iters: number, fn: (i: number) => Promise<void>): Promise<number> {
  const warmup = Math.min(50, Math.max(5, Math.floor(iters / 10)));
  for (let i = 0; i < warmup; i++) await fn(i);
  const start = performance.now();
  for (let i = 0; i < iters; i++) await fn(i);
  const elapsedSec = Math.max(1e-6, (performance.now() - start) / 1000);
  return iters / elapsedSec;
}

function fmtOps(ops: number): string {
  if (ops >= 1_000_000) return `${(ops / 1_000_000).toFixed(2)}M/s`;
  if (ops >= 1_000) return `${(ops / 1_000).toFixed(1)}K/s`;
  return `${ops.toFixed(1)}/s`;
}

async function main() {
  const baselineDir = mkdtempSync(path.join(tmpdir(), "gatekeep-bench-"));
  try {
    extractBaseline(baselineDir);

    const load = async (base: string, rel: string) => import(pathToFileURL(path.join(base, rel)).href);

    const [
      beforeBase62, afterBase62,
      beforeCrypto, afterCrypto,
      beforeUA, afterUA,
      beforeRL, afterRL,
      beforeWH, afterWH,
      beforeWHHttp, afterWHHttp,
      beforeNC, afterNC,
    ] = await Promise.all([
      load(baselineDir, "src/lib/base62.ts"), load(REPO_ROOT, "src/lib/base62.ts"),
      load(baselineDir, "src/lib/crypto.ts"), load(REPO_ROOT, "src/lib/crypto.ts"),
      load(baselineDir, "src/lib/userAgent.ts"), load(REPO_ROOT, "src/lib/userAgent.ts"),
      load(baselineDir, "src/middleware/rateLimiter.ts"), load(REPO_ROOT, "src/middleware/rateLimiter.ts"),
      load(baselineDir, "src/lib/webhook.ts"), load(REPO_ROOT, "src/lib/webhook.ts"),
      load(baselineDir, "src/lib/webhookHttp.ts"), load(REPO_ROOT, "src/lib/webhookHttp.ts"),
      load(baselineDir, "src/lib/noteContent.ts"), load(REPO_ROOT, "src/lib/noteContent.ts"),
    ]);

    const results: BenchResult[] = [];
    const record = (name: string, beforeOps: number, afterOps: number) =>
      results.push({ name, beforeOps, afterOps, speedup: afterOps / beforeOps });

    // 1. Rate Limiter (sliding window with max=2000 active entries)
    {
      const mkLimiter = (mod: typeof afterRL, max: number) => mod.createRateLimiter({ windowMs: 60_000, max });
      const bLim = mkLimiter(beforeRL, 2000);
      const aLim = mkLimiter(afterRL, 2000);
      const req = { headers: {}, ip: "203.0.113.5" } as never;
      const noop = () => {};
      const res = { setHeader: noop, status: () => ({ json: noop }) } as never;
      // Pre-fill 1500 entries in window
      for (let i = 0; i < 1500; i++) { bLim(req, res, noop); aLim(req, res, noop); }
      record(
        "rateLimiter (window=1500, allow/deny)",
        measure(20_000, (i) => { (req as { ip: string }).ip = i % 2 === 0 ? "203.0.113.5" : "203.0.113.6"; bLim(req, res, noop); }),
        measure(20_000, (i) => { (req as { ip: string }).ip = i % 2 === 0 ? "203.0.113.5" : "203.0.113.6"; aLim(req, res, noop); })
      );
    }

    // 2. Rate Limiter (blocked spam burst — previously grew array O(N^2)!)
    {
      const bLim = beforeRL.createRateLimiter({ windowMs: 60_000, max: 10 });
      const aLim = afterRL.createRateLimiter({ windowMs: 60_000, max: 10 });
      const req = { headers: {}, ip: "198.51.100.99" } as never;
      const noop = () => {};
      const res = { setHeader: noop, status: () => ({ json: noop }) } as never;
      record(
        "rateLimiter (blocked burst, 20k reqs)",
        measure(20_000, () => bLim(req, res, noop)),
        measure(20_000, () => aLim(req, res, noop))
      );
    }

    // 3. Base62 generateSlug(7)
    record(
      "base62.generateSlug(7)",
      measure(100_000, () => beforeBase62.generateSlug(7)),
      measure(100_000, () => afterBase62.generateSlug(7))
    );

    // 4. Base62 encodeBase62 + decodeBase62 (64-bit & 128-bit)
    {
      const vals = [0n, 62n, 9876543210123456789n, (1n << 120n) + 123456789n];
      const strs = vals.map((v) => afterBase62.encodeBase62(v));
      record(
        "base62.encodeBase62 (mixed bigints)",
        measure(100_000, (i) => beforeBase62.encodeBase62(vals[i & 3])),
        measure(100_000, (i) => afterBase62.encodeBase62(vals[i & 3]))
      );
      record(
        "base62.decodeBase62 (mixed strings)",
        measure(100_000, (i) => beforeBase62.decodeBase62(strs[i & 3])),
        measure(100_000, (i) => afterBase62.decodeBase62(strs[i & 3]))
      );
    }

    // 5. userAgent.parseUserAgent
    {
      const uas = [
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0",
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
        "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
        "curl/8.5.0",
      ];
      record(
        "userAgent.parseUserAgent",
        measure(200_000, (i) => beforeUA.parseUserAgent(uas[i & 3])),
        measure(200_000, (i) => afterUA.parseUserAgent(uas[i & 3]))
      );
    }

    // 6. crypto.decryptText malformed/truncated payload rejection (fail-fast before scrypt)
    {
      const badPayloads = [
        "deadbeef:00112233:4455:abcd",
        "zz:00112233445566778899aabb:00112233445566778899aabbccddeeff:aa",
      ];
      record(
        "crypto.decryptText (malformed reject)",
        measure(30, (i) => { try { beforeCrypto.decryptText(badPayloads[i & 1], "pass"); } catch {} }),
        measure(50_000, (i) => { try { afterCrypto.decryptText(badPayloads[i & 1], "pass"); } catch {} })
      );
    }

    // 7. webhook.signWebhookPayload
    {
      const secret = "gk_sec_" + "a".repeat(64);
      const body = JSON.stringify({ event: "link.accessed", timestamp: "2026-12-01T00:00:00.000Z", data: { slug: "aB3xK9z", readsCount: 1 } });
      record(
        "webhook.signWebhookPayload",
        measure(100_000, () => beforeWH.signWebhookPayload(body, secret)),
        measure(100_000, () => afterWH.signWebhookPayload(body, secret))
      );
    }

    // 8. webhookHttp.assertSafeWebhookUrl (IP literal validation)
    {
      const urls = ["https://93.184.216.34/hook", "https://127.0.0.1/hook", "https://[::1]/hook"];
      record(
        "webhookHttp.assertSafeWebhookUrl (IPs)",
        await measureAsync(10_000, async (i) => { try { await beforeWHHttp.assertSafeWebhookUrl(urls[i % 3]); } catch {} }),
        await measureAsync(10_000, async (i) => { try { await afterWHHttp.assertSafeWebhookUrl(urls[i % 3]); } catch {} })
      );
    }

    // 9. noteContent.prepareNoteContent (no-op metadata update)
    {
      const existing = { content: "hello world", isEncrypted: true };
      record(
        "noteContent.prepareNoteContent (meta no-op)",
        measure(500_000, () => beforeNC.prepareNoteContent(existing, {})),
        measure(500_000, () => afterNC.prepareNoteContent(existing, {}))
      );
    }

    console.log(`\nGateKeep Benchmark: BEFORE (${BASELINE_REF}) vs AFTER (overhaul)\n`);
    console.log("Benchmark".padEnd(42) + "BEFORE".padStart(14) + "AFTER".padStart(14) + "Speedup".padStart(12));
    console.log("-".repeat(82));
    for (const r of results) {
      console.log(
        r.name.padEnd(42) +
          fmtOps(r.beforeOps).padStart(14) +
          fmtOps(r.afterOps).padStart(14) +
          `${r.speedup.toFixed(2)}x`.padStart(12)
      );
    }
  } finally {
    rmSync(baselineDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
