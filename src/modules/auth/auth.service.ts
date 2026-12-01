import argon2 from "argon2";
import { and, eq, gt } from "drizzle-orm";
import { db } from "../../db/index";
import { refreshTokens, users } from "../../db/schema";
import { ARGON2_OPTIONS, httpError } from "../../lib/http";
import { hashToken, signAccessToken, signRefreshToken, verifyRefreshToken, type RefreshTokenPayload } from "../../lib/jwt";

async function issueTokenPair(userId: string, email: string) {
  const accessToken = signAccessToken({ sub: userId, email });
  const { token: refreshToken, expiresAt } = signRefreshToken(userId);
  await db.insert(refreshTokens).values({ userId, tokenHash: hashToken(refreshToken), expiresAt, isRevoked: false });
  return { accessToken, refreshToken };
}

export async function signup(email: string, password: string, firstName = "", lastName = "") {
  const normalized = email.toLowerCase();
  const existing = await db.query.users.findFirst({ where: eq(users.email, normalized), columns: { id: true } });
  if (existing) throw httpError(409, "Email already registered");

  const passwordHash = await argon2.hash(password, ARGON2_OPTIONS);
  const [user] = await db
    .insert(users)
    .values({ email: normalized, passwordHash, firstName, lastName })
    .returning();

  const safeUser = { id: user.id, email: user.email, createdAt: user.createdAt };
  return { user: safeUser, ...(await issueTokenPair(user.id, user.email)) };
}

export async function login(email: string, password: string) {
  const user = await db.query.users.findFirst({ where: eq(users.email, email.toLowerCase()) });
  if (!user) {
    await argon2.hash("dummy_constant_time_op", ARGON2_OPTIONS);
    throw httpError(401, "Invalid credentials");
  }
  if (!(await argon2.verify(user.passwordHash, password))) throw httpError(401, "Invalid credentials");

  return {
    user: { id: user.id, email: user.email, createdAt: user.createdAt },
    ...(await issueTokenPair(user.id, user.email)),
  };
}

export async function refreshTokens_rotate(rawRefreshToken: string) {
  let payload: RefreshTokenPayload;
  try {
    payload = verifyRefreshToken(rawRefreshToken);
  } catch {
    throw httpError(401, "Invalid refresh token");
  }

  const tokenHash = hashToken(rawRefreshToken);
  return db.transaction(async (tx) => {
    const [stored] = await tx
      .update(refreshTokens)
      .set({ isRevoked: true })
      .where(and(eq(refreshTokens.tokenHash, tokenHash), eq(refreshTokens.isRevoked, false), gt(refreshTokens.expiresAt, new Date())))
      .returning({ userId: refreshTokens.userId });

    if (!stored || stored.userId !== payload.sub) {
      // Reuse detection: if an already-revoked token for this user is replayed, revoke all active sessions
      const replayed = await tx.query.refreshTokens.findFirst({
        where: and(eq(refreshTokens.tokenHash, tokenHash), eq(refreshTokens.isRevoked, true)),
        columns: { userId: true },
      });
      if (replayed) {
        await tx.update(refreshTokens).set({ isRevoked: true }).where(eq(refreshTokens.userId, replayed.userId));
      }
      throw httpError(401, "Refresh token expired or revoked");
    }

    const user = await tx.query.users.findFirst({ where: eq(users.id, stored.userId), columns: { id: true, email: true } });
    if (!user) throw httpError(401, "User not found");

    const accessToken = signAccessToken({ sub: user.id, email: user.email });
    const { token: refreshToken, expiresAt } = signRefreshToken(user.id);
    await tx.insert(refreshTokens).values({ userId: user.id, tokenHash: hashToken(refreshToken), expiresAt, isRevoked: false });
    return { accessToken, refreshToken };
  });
}

export async function logout(rawRefreshToken: string) {
  await db.update(refreshTokens).set({ isRevoked: true }).where(eq(refreshTokens.tokenHash, hashToken(rawRefreshToken)));
}

export async function logoutAll(userId: string) {
  await db.update(refreshTokens).set({ isRevoked: true }).where(eq(refreshTokens.userId, userId));
}
