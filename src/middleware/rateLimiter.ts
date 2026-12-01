import type { Request, Response, NextFunction } from "express";

export type RateLimitMiddleware = (req: Request, res: Response, next: NextFunction) => void;
interface RateLimitOptions { windowMs: number; max: number; message?: string; maxClients?: number }
interface RingRecord { buf: Float64Array; head: number; count: number }

export function createRateLimiter(options: RateLimitOptions): RateLimitMiddleware {
  const { windowMs, max, message = "Too many requests, please try again later.", maxClients = 50_000 } = options;
  if (!(windowMs > 0) || !Number.isInteger(max) || max < 0) {
    throw new Error("RateLimiter requires windowMs > 0 and non-negative integer max");
  }

  const cap = Math.max(1, max);
  const store = new Map<string, RingRecord>();
  const evictExpired = (rec: RingRecord, now: number) => {
    while (rec.count > 0 && now - rec.buf[rec.head] >= windowMs) {
      rec.head = (rec.head + 1) % cap;
      rec.count--;
    }
  };

  setInterval(() => {
    const now = Date.now();
    for (const [key, rec] of store) {
      evictExpired(rec, now);
      if (rec.count === 0) store.delete(key);
    }
  }, 5 * 60 * 1000).unref();

  return (req: Request, res: Response, next: NextFunction) => {
    const ip = req.ip || "unknown";
    const now = Date.now();
    let rec = store.get(ip);

    if (!rec) {
      if (store.size >= maxClients) {
        const oldestKey = store.keys().next().value;
        if (oldestKey !== undefined) store.delete(oldestKey);
      }
      rec = { buf: new Float64Array(cap), head: 0, count: 0 };
      store.set(ip, rec);
    } else {
      evictExpired(rec, now);
    }

    if (rec.count >= max) {
      const oldest = rec.count > 0 ? rec.buf[rec.head] : now;
      const resetSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      res.setHeader("RateLimit-Limit", max);
      res.setHeader("RateLimit-Remaining", 0);
      res.setHeader("RateLimit-Reset", resetSec);
      res.setHeader("Retry-After", resetSec);
      res.status(429).json({ message, code: "RATE_LIMIT_EXCEEDED", retryAfterSeconds: resetSec });
      return;
    }

    rec.buf[(rec.head + rec.count) % cap] = now;
    rec.count++;
    res.setHeader("RateLimit-Limit", max);
    res.setHeader("RateLimit-Remaining", max - rec.count);
    res.setHeader("RateLimit-Reset", Math.max(1, Math.ceil((rec.buf[rec.head] + windowMs - now) / 1000)));
    next();
  };
}

export const authLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: process.env.NODE_ENV === "production" ? 10 : 100, message: "Too many authentication attempts. Please try again in 15 minutes." });
export const resolveLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 60, message: "Too many link access requests. Please slow down." });
export const apiLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 120, message: "API rate limit exceeded. Please try again later." });
