import jwt, { type SignOptions } from "jsonwebtoken";
import crypto from "node:crypto";

export interface AccessTokenPayload {
  sub: string;
  email: string;
  iat?: number;
  exp?: number;
}

export interface RefreshTokenPayload {
  sub: string;
  jti: string;
}

const TTL_UNITS: Record<string, number> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

function requireSecret(name: "JWT_ACCESS_SECRET" | "JWT_REFRESH_SECRET"): string {
  const secret = process.env[name];
  if (!secret) throw new Error(`${name} not set`);
  return secret;
}

function parseTTLtoMs(ttl: string): number {
  const match = ttl.match(/^(\d+)([smhd])$/);
  if (!match) throw new Error(`Invalid TTL format: ${ttl}`);
  return parseInt(match[1], 10) * TTL_UNITS[match[2]];
}

export function signAccessToken(payload: Omit<AccessTokenPayload, "iat" | "exp">): string {
  return jwt.sign(payload, requireSecret("JWT_ACCESS_SECRET"), {
    expiresIn: (process.env.JWT_ACCESS_EXPIRES_IN || "15m") as SignOptions["expiresIn"],
    algorithm: "HS256",
  });
}

export function signRefreshToken(userId: string): { token: string; jti: string; expiresAt: Date } {
  const expiresIn = process.env.JWT_REFRESH_EXPIRES_IN || "7d";
  const jti = crypto.randomUUID();
  const token = jwt.sign({ sub: userId, jti }, requireSecret("JWT_REFRESH_SECRET"), {
    expiresIn: expiresIn as SignOptions["expiresIn"],
    algorithm: "HS256",
  });
  return { token, jti, expiresAt: new Date(Date.now() + parseTTLtoMs(expiresIn)) };
}

export function verifyAccessToken(token: string): AccessTokenPayload {
  return jwt.verify(token, requireSecret("JWT_ACCESS_SECRET")) as AccessTokenPayload;
}

export function verifyRefreshToken(token: string): RefreshTokenPayload {
  return jwt.verify(token, requireSecret("JWT_REFRESH_SECRET")) as RefreshTokenPayload;
}

export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}
