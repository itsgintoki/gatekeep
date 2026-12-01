import { Router, type Response } from "express";
import { z } from "zod";
import * as AuthService from "./auth.service";
import { authenticate } from "../../middleware/authenticate";
import { authLimiter } from "../../middleware/rateLimiter";

const signupSchema = z.object({
  firstName: z.string().trim().max(255).optional(),
  lastName: z.string().trim().max(255).optional(),
  email: z.string().email("Invalid email format").trim().toLowerCase(),
  password: z.string().min(8, "Password must be at least 8 characters").max(128, "Password must be less than 128 characters"),
});

const loginSchema = z.object({
  email: z.string().email().trim().toLowerCase(),
  password: z.string().min(1, "Password is required"),
});

const ACCESS_TTL_MS = 15 * 60 * 1000;
const REFRESH_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function setAuthCookies(res: Response, accessToken: string, refreshToken: string) {
  const secure = process.env.NODE_ENV === "production";
  res.clearCookie("refresh_token", { path: "/auth/refresh" });
  res.cookie("access_token", accessToken, { httpOnly: true, secure, sameSite: "strict", maxAge: ACCESS_TTL_MS });
  res.cookie("refresh_token", refreshToken, { httpOnly: true, secure, sameSite: "strict", maxAge: REFRESH_TTL_MS, path: "/auth" });
}

function clearAuthCookies(res: Response) {
  res.clearCookie("access_token");
  res.clearCookie("refresh_token", { path: "/auth" });
  res.clearCookie("refresh_token", { path: "/auth/refresh" });
}

const router = Router();

router.post("/signup", authLimiter, async (req, res) => {
  const { email, password, firstName, lastName } = signupSchema.parse(req.body);
  const { user, accessToken, refreshToken } = await AuthService.signup(email, password, firstName, lastName);
  setAuthCookies(res, accessToken, refreshToken);
  res.status(201).json({ message: "Account created", user, accessToken });
});

router.post("/login", authLimiter, async (req, res) => {
  const { email, password } = loginSchema.parse(req.body);
  const { user, accessToken, refreshToken } = await AuthService.login(email, password);
  setAuthCookies(res, accessToken, refreshToken);
  res.json({ message: "Logged in", user, accessToken });
});

router.post("/refresh", async (req, res) => {
  const rawToken = req.cookies?.refresh_token || req.headers["x-refresh-token"];
  if (!rawToken || typeof rawToken !== "string") {
    res.status(401).json({ message: "No refresh token provided" });
    return;
  }
  const { accessToken, refreshToken } = await AuthService.refreshTokens_rotate(rawToken);
  setAuthCookies(res, accessToken, refreshToken);
  res.json({ message: "Tokens rotated", accessToken });
});

router.post("/logout", async (req, res) => {
  const rawToken = req.cookies?.refresh_token || req.headers["x-refresh-token"];
  if (rawToken && typeof rawToken === "string") await AuthService.logout(rawToken);
  clearAuthCookies(res);
  res.json({ message: "Logged out" });
});

router.post("/logout-all", authenticate, async (req, res) => {
  await AuthService.logoutAll(req.user!.id);
  clearAuthCookies(res);
  res.json({ message: "All refresh sessions revoked. Existing access tokens expire within 15 minutes." });
});

router.get("/me", authenticate, (req, res) => {
  res.json({ user: req.user });
});

export default router;
