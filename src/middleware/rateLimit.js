import { rateLimit, ipKeyGenerator } from "express-rate-limit";
import { config } from "../config.js";

const isTestEnv = process.env.NODE_ENV === "test";

if (config.NODE_ENV === "production" && !config.REDIS_URL) {
  console.warn(
    "[RateLimit] REDIS_URL is not configured in production; using in-memory rate-limit store (configure REDIS_URL for multi-instance distributed rate limiting)."
  );
}

function makeLimiter({ windowMs, limit, keyGenerator, message, skipInTest = false, skip }) {
  return rateLimit({
    windowMs,
    limit: skipInTest && isTestEnv ? 10000 : limit,
    standardHeaders: true,
    legacyHeaders: false,
    ...(keyGenerator ? { keyGenerator } : {}),
    ...(skip ? { skip } : {}),
    handler: (_req, res) => {
      res.setHeader("Retry-After", String(Math.ceil(windowMs / 1000)));
      return res.status(429).json(message);
    },
  });
}

export const contactLimiter = makeLimiter({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  message: { error: "Too many messages. Try again in an hour." },
});

export const subscribeLimiter = makeLimiter({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  message: { error: "Too many requests. Try again in an hour." },
});

// True for the session check every page load makes (GET /api/auth/me). It is not an authentication
// attempt, so it must not consume the shared auth budget that also guards login/registration.
const isSessionCheck = (req) => req.method === "GET" && req.path === "/me";

export const authLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  skipInTest: true,
  skip: isSessionCheck,
  message: { error: "Too many authentication attempts. Please try again in 15 minutes." },
});

// Separate, per-minute budget for GET /api/auth/me. Normal navigation makes a handful of calls per minute;
// this only stops a runaway client or scripted abuse. It cannot affect login, which has its own limiters.
export const sessionCheckLimiter = makeLimiter({
  windowMs: 60 * 1000,
  limit: 120,
  skipInTest: true,
  message: { error: "Too many session checks. Please slow down." },
});

export const loginIpLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  skipInTest: true,
  message: { error: "Too many login attempts from this IP. Please try again in 15 minutes." },
});

export const loginAccountLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipInTest: true,
  keyGenerator: (req) => {
    const email = req.body?.email;
    return typeof email === "string" && email.trim()
      ? `login:${email.trim().toLowerCase()}`
      : ipKeyGenerator(req.ip);
  },
  message: { error: "Too many login attempts for this account. Please try again in 15 minutes." },
});

export const registerLimiter = makeLimiter({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  skipInTest: true,
  message: { error: "Too many registration attempts. Please try again later." },
});

export const forgotPasswordLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  skipInTest: true,
  keyGenerator: (req) => {
    const email = req.body?.email;
    return typeof email === "string" && email.trim()
      ? `reset:${email.trim().toLowerCase()}`
      : ipKeyGenerator(req.ip);
  },
  message: { error: "Too many password reset requests. Please try again in 15 minutes." },
});

export const walletAuthLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 25,
  skipInTest: true,
  message: { error: "Too many wallet authentication requests. Please try again in 15 minutes." },
});

export const otpSendLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 3,
  message: { error: "Too many code requests. Please try again in 15 minutes." },
});

// OTP verification: one limiter per IP and one per target email, so a single
// address cannot be hammered from many IPs and one IP cannot sweep many addresses.
export const otpVerifyIpLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  message: { error: "Too many verification attempts. Please try again in 15 minutes." },
});

export const otpVerifyEmailLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  keyGenerator: (req) => {
    const dest = req.body?.destination;
    return typeof dest === "string" && dest.trim()
      ? `email:${dest.trim().toLowerCase()}`
      : ipKeyGenerator(req.ip);
  },
  message: { error: "Too many verification attempts. Please try again in 15 minutes." },
});

export const otpVerifyLimiters = [otpVerifyIpLimiter, otpVerifyEmailLimiter];

export const publicApiLimiter = makeLimiter({
  windowMs: 60 * 1000,
  limit: 120,
  skipInTest: true,
  message: { error: "Too many requests. Please slow down." },
});

export const financialLimiter = makeLimiter({
  windowMs: 60 * 1000,
  limit: 20,
  skipInTest: true,
  keyGenerator: (req) => (req.user?.id ? `fin:${req.user.id}` : ipKeyGenerator(req.ip)),
  message: { error: "Too many financial requests. Please wait a moment and try again." },
});

export const rateLimitConfigSummary = {
  backend: config.REDIS_URL ? "redis" : "memory",
  redisConfigured: Boolean(config.REDIS_URL),
  limits: {
    authGlobal: "60 / 15m per IP (excludes GET /me)",
    sessionCheck: "120 / 1m per IP (GET /me)",
    loginIp: "20 / 15m per IP",
    loginAccount: "10 / 15m per email",
    register: "10 / 60m per IP",
    forgotPassword: "5 / 15m per email",
    walletAuth: "25 / 15m per IP",
    otpSend: "3 / 15m per IP",
    otpVerify: "20 / 15m per IP + 10 / 15m per email",
    financial: "20 / 1m per user",
    publicApi: "120 / 1m per IP",
    adminApi: "30-60 / 1m per IP",
  },
};
