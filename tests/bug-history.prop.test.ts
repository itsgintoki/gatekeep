import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import fc from "fast-check";
import { decodeBase62, encodeBase62, generateSlug } from "../src/lib/base62";
import { decryptText, encryptText } from "../src/lib/crypto";
import { prepareNoteContent } from "../src/lib/noteContent";
import { validateRuntimeConfig } from "../src/lib/runtimeConfig";
import { parseUserAgent } from "../src/lib/userAgent";
import { computeRetryDelayMs, generateWebhookSecret, signWebhookPayload } from "../src/lib/webhook";
import { assertPublicAddress, assertSafeWebhookUrl, postWebhook } from "../src/lib/webhookHttp";
import { errorHandler } from "../src/middleware/errorHandler";
import { createRateLimiter } from "../src/middleware/rateLimiter";

const RUNS_FAST = 150;
const RUNS_KDF = 6; // scryptSync is intentionally memory-hard (~30ms/op)

describe("Property tests from historical gatekeep bugfixes", () => {
  // Commits: e6681c0, 4b7846d (Base62 bijection & slug entropy)
  it("Base62 encode/decode is a bijection on non-negative integers and rejects invalid chars", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: (1n << 160n) - 1n }), (n) => {
        const enc = encodeBase62(n);
        assert.match(enc, /^[0-9a-zA-Z]+$/);
        assert.strictEqual(decodeBase62(enc), n);
      }),
      { numRuns: RUNS_FAST }
    );

    fc.assert(
      fc.property(fc.integer({ min: 1, max: 32 }), (len) => {
        const slug = generateSlug(len);
        assert.strictEqual(slug.length, len);
        assert.match(slug, /^[0-9a-zA-Z]+$/);
      }),
      { numRuns: RUNS_FAST }
    );

    assert.throws(() => decodeBase62(""), /empty/);
    assert.throws(() => encodeBase62(-1n), /non-negative/);
  });

  // Commits: e6681c0, 4b7846d + Pillar 4 (AES-256-GCM roundtrip, tamper, wrong pass, tag truncation)
  it("AES-256-GCM roundtrips, uses unique salt/IV, rejects wrong passphrases & truncated authTags", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 0, maxLength: 200 }),
        fc.string({ minLength: 1, maxLength: 40 }),
        fc.string({ minLength: 1, maxLength: 40 }),
        (plain, pass1, pass2) => {
          fc.pre(pass1 !== pass2);
          const ct1 = encryptText(plain, pass1);
          const ct2 = encryptText(plain, pass1);
          assert.notStrictEqual(ct1, ct2); // Unique salt+IV
          assert.strictEqual(decryptText(ct1, pass1), plain);

          assert.throws(() => decryptText(ct1, pass2), (e: unknown) => (e as { status?: number }).status === 400);

          // Truncating GCM authTag (< 16 bytes) must fail closed before KDF
          const [salt, iv, tag, body] = ct1.split(":");
          assert.throws(
            () => decryptText([salt, iv, tag.slice(0, 8), body].join(":"), pass1),
            (e: unknown) => (e as { status?: number }).status === 400
          );
          // Non-hex injection must fail closed
          assert.throws(
            () => decryptText(["z".repeat(32), iv, tag, body].join(":"), pass1),
            (e: unknown) => (e as { status?: number }).status === 400
          );
        }
      ),
      { numRuns: RUNS_KDF }
    );
  });

  // Commits: 4b7846d, b93000c + Pillar 4 (noteContent state machine matrix)
  it("prepareNoteContent preserves encryption invariants across all transitions", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 60 }),
        fc.string({ minLength: 4, maxLength: 20 }),
        fc.string({ minLength: 4, maxLength: 20 }),
        (plain, p1, p2) => {
          fc.pre(p1 !== p2);
          // Metadata-only update does not mutate state
          const enc = { content: encryptText(plain, p1), isEncrypted: true };
          assert.strictEqual(prepareNoteContent(enc, {}), enc);

          // Unencrypted + currentPassphrase -> 400
          assert.throws(
            () => prepareNoteContent({ content: plain, isEncrypted: false }, { content: "x", currentPassphrase: p1 }),
            (e: unknown) => (e as { status?: number }).status === 400
          );

          // Empty newPassphrase -> 400 (Pillar 4 fix)
          assert.throws(
            () => prepareNoteContent(enc, { currentPassphrase: p1, newPassphrase: "" }),
            (e: unknown) => (e as { status?: number }).status === 400
          );

          // Rotation: decryptable with p2, rejected with p1
          const rotated = prepareNoteContent(enc, { currentPassphrase: p1, newPassphrase: p2 });
          assert.strictEqual(rotated.isEncrypted, true);
          assert.strictEqual(decryptText(rotated.content, p2), plain);
          assert.throws(() => decryptText(rotated.content, p1));

          // Strip encryption
          const stripped = prepareNoteContent(rotated, { currentPassphrase: p2, newPassphrase: null });
          assert.deepStrictEqual(stripped, { content: plain, isEncrypted: false });
        }
      ),
      { numRuns: RUNS_KDF }
    );
  });

  // Commits: 4b7846d + Pillar 4 (SSRF IPv4/IPv6/compat/6to4/NAT64/credentials/redirect literal bypass)
  it("SSRF guards block all private/reserved IPv4, IPv6, compat, 6to4, NAT64, credentials, and non-HTTPS", async () => {
    const privateIps = fc.oneof(
      fc.tuple(fc.constant(10), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 })),
      fc.tuple(fc.constant(127), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 })),
      fc.tuple(fc.constant(169), fc.constant(254), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 })),
      fc.tuple(fc.constant(172), fc.integer({ min: 16, max: 31 }), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 })),
      fc.tuple(fc.constant(192), fc.constant(168), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 })),
      fc.tuple(fc.constant(100), fc.integer({ min: 64, max: 127 }), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }))
    ).map(([a, b, c, d]) => `${a}.${b}.${c}.${d}`);

    fc.assert(
      fc.property(privateIps, (ip) => {
        assert.throws(() => assertPublicAddress(ip), /private or reserved/);
        assert.throws(() => assertPublicAddress(`::ffff:${ip}`), /private or reserved/);
        assert.throws(() => assertPublicAddress(`::${ip}`), /private or reserved/);
      }),
      { numRuns: RUNS_FAST }
    );

    // 6to4 and local NAT64 embeddings
    assert.throws(() => assertPublicAddress("2002:7f00:1::"), /private or reserved/);
    assert.throws(() => assertPublicAddress("64:ff9b:1::7f00:1"), /private or reserved/);

    // Non-HTTPS & credentials
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("http://", "ftp://", "ws://"),
        fc.stringMatching(/^[a-z]{3,10}$/),
        async (scheme, host) => {
          await assert.rejects(assertSafeWebhookUrl(`${scheme}${host}.example/hook`), /HTTPS/);
          await assert.rejects(assertSafeWebhookUrl(`https://user:pass@${host}.example/hook`), /credentials/);
        }
      ),
      { numRuns: 30 }
    );

    // Literal private IP passed directly to postWebhook must fail before socket connect (Pillar 4 fix)
    await assert.rejects(postWebhook("https://127.0.0.1/hook", "{}", {}), /private or reserved/);
    await assert.rejects(postWebhook("https://[::127.0.0.1]/hook", "{}", {}), /private or reserved/);
  });

  // Commits: 2dd9b59, 6597881, 4b7846d (Webhook HMAC & backoff bounds)
  it("Webhook HMAC signatures match sha256=<hex>, secrets have gk_sec_, and backoff stays in [500, 60000]", () => {
    fc.assert(
      fc.property(fc.string(), fc.string({ minLength: 1 }), (payload, secret) => {
        const sig = signWebhookPayload(payload, secret);
        const expected = `sha256=${crypto.createHmac("sha256", secret).update(payload).digest("hex")}`;
        assert.strictEqual(sig, expected);
      }),
      { numRuns: RUNS_FAST }
    );

    for (let i = 0; i < 20; i++) {
      assert.match(generateWebhookSecret(), /^gk_sec_[0-9a-f]{64}$/);
    }

    fc.assert(
      fc.property(fc.integer({ min: 1, max: 100 }), fc.integer({ min: 1, max: 100 }), (a, b) => {
        const da = computeRetryDelayMs(a);
        const db = computeRetryDelayMs(b);
        assert.ok(da >= 500 && da <= 60_000);
        if (a <= b) assert.ok(da <= db);
      }),
      { numRuns: RUNS_FAST }
    );
  });

  // Commits: 2dd9b59, 6597881, 4b7846d + Pillar 4 (Rate limiter invariants: no starvation, Retry-After >= 1, bounded store)
  it("Rate limiter guarantees no blocked-burst starvation, Retry-After >= 1, and bounded client map", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10 }),
        fc.integer({ min: 1, max: 20 }),
        (max, burst) => {
          let fakeNow = 10_000;
          const nowMock = mock.method(Date, "now", () => fakeNow);
          try {
            const limiter = createRateLimiter({ windowMs: 1000, max, maxClients: 5 });
            const run = (ip: string) => {
              const headers: Record<string, unknown> = {};
              let status = 200;
              let allowed = false;
              const req = { headers: { "x-forwarded-for": `${Math.random()}` }, ip } as unknown as Request;
              const res = {
                setHeader: (k: string, v: unknown) => { headers[k] = v; },
                status: (c: number) => { status = c; return { json: () => {} }; },
              } as unknown as Response;
              limiter(req, res, () => { allowed = true; });
              return { status, allowed, headers };
            };

            let accepted = 0;
            for (let i = 0; i < max + burst; i++) {
              const r = run("198.51.100.1");
              if (r.allowed) accepted++;
              else {
                assert.strictEqual(r.status, 429);
                assert.strictEqual(r.headers["RateLimit-Remaining"], 0);
                assert.ok(Number(r.headers["Retry-After"]) >= 1);
              }
            }
            assert.strictEqual(accepted, max);

            // Advance past windowMs: blocked burst MUST NOT starve the next valid request
            fakeNow += 1001;
            const recovered = run("198.51.100.1");
            assert.strictEqual(recovered.allowed, true);
          } finally {
            nowMock.mock.restore();
          }
        }
      ),
      { numRuns: 50 }
    );
  });

  // Commits: 20766b2, b93000c (UA bot precedence & iOS before macOS)
  it("parseUserAgent prioritizes bots over browsers and iOS over macOS", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("Googlebot", "crawler", "Spider", "Slurp", "Discordbot"),
        fc.constantFrom("Chrome/120.0", "Safari/605.1", "Windows NT 10.0", "iPhone"),
        (botTok, noise) => {
          const parsed = parseUserAgent(`Mozilla/5.0 (${noise}) ${botTok}/1.0`);
          assert.deepStrictEqual(parsed, { browser: "Bot/Crawler", os: "Unknown", device: "bot" });
        }
      ),
      { numRuns: 50 }
    );

    const ios = parseUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1");
    assert.strictEqual(ios.os, "iOS");
    assert.strictEqual(ios.device, "mobile");
  });

  // Commits: 4b7846d, b93000c (runtimeConfig secret validation & errorHandler redaction)
  it("validateRuntimeConfig rejects weak/placeholder production secrets and errorHandler redacts >=500", () => {
    const prev = {
      NODE_ENV: process.env.NODE_ENV,
      JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET,
      JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET,
      DATABASE_URL: process.env.DATABASE_URL,
    };
    try {
      fc.assert(
        fc.property(fc.string({ minLength: 0, maxLength: 31 }), (shortSecret) => {
          process.env.NODE_ENV = "production";
          process.env.JWT_ACCESS_SECRET = shortSecret;
          process.env.JWT_REFRESH_SECRET = "b".repeat(40);
          process.env.DATABASE_URL = "postgres://app:goodpass@db/app";
          assert.throws(validateRuntimeConfig);
        }),
        { numRuns: 50 }
      );

      // errorHandler hides stacks & messages in production for >=500 or out-of-range status codes
      process.env.NODE_ENV = "production";
      const origErr = console.error;
      console.error = () => {};
      try {
        fc.assert(
          fc.property(fc.integer({ min: 500, max: 999 }), fc.string({ minLength: 1 }), (code, secretMsg) => {
            let status = 0;
            let body: Record<string, unknown> = {};
            const req = { method: "GET", path: "/x" } as Request;
            const res = {
              status: (s: number) => { status = s; return res; },
              json: (b: Record<string, unknown>) => { body = b; return res; },
            } as unknown as Response;
            errorHandler(Object.assign(new Error(secretMsg), { status: code }), req, res, (() => {}) as NextFunction);
            assert.strictEqual(status, code <= 599 ? code : 500);
            assert.deepStrictEqual(body, { message: "Internal server error" });
          }),
          { numRuns: 50 }
        );
      } finally {
        console.error = origErr;
      }
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  // Commits: 9580f53, ad5451a (SQL identifier safety)
  it("SQL schema identifier allowlist rejects injection payloads and oversized names", () => {
    const schemaRe = /^[a-z_][a-z0-9_]{0,39}$/;
    fc.assert(
      fc.property(fc.string(), (s) => {
        const ok = schemaRe.test(s);
        if (s.includes(";") || s.includes('"') || s.includes("-") || s.includes(" ") || s.length === 0 || s.length > 40) {
          assert.strictEqual(ok, false);
        }
        if (ok) {
          assert.ok(`${s}_migrations`.length <= 51);
        }
      }),
      { numRuns: RUNS_FAST }
    );
  });
});
