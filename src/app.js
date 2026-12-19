import crypto from "crypto";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import { config } from "./config.js";
import { supabase } from "./supabase.js";
import contentRoutes from "./routes/content.js";
import formRoutes from "./routes/forms.js";
import authRoutes from "./routes/auth.js";
import userRoutes from "./routes/user.js";
import adminRoutes from "./routes/admin.js";
import dashboardRouter from "./routes/dashboard.js";
import transactionsRouter from "./routes/transactions.js";
import stakingRouter from "./routes/staking.js";
import rewardsRouter from "./routes/rewards.js";
import announcementsRouter from "./routes/announcements.js";
import { requireAuth } from "./middleware/auth.js";
import { financialLimiter, publicApiLimiter, rateLimitConfigSummary } from "./middleware/rateLimit.js";
import { isBlockchainConfigured, isTokenConfigured, isTreasuryConfigured } from "./lib/blockchain.js";

import kycRouter from "./routes/kyc.js";
import supportRouter from "./routes/support.js";
import withdrawalsRouter from "./routes/withdrawals.js";
import membershipRouter from "./routes/membership.js";
import donationsRouter from "./routes/donations.js";
import presaleRouter from "./routes/presale.js";
import transfersRouter from "./routes/transfers.js";
import conversionRouter from "./routes/conversion.js";
import vestingRouter from "./routes/vesting.js";

const app = express();

app.disable("x-powered-by");

// Request ID + Request Timeout + Structured request logging (no secrets/PII)
app.use((req, res, next) => {
  const reqId = typeof req.headers["x-request-id"] === "string" && req.headers["x-request-id"].trim()
    ? req.headers["x-request-id"].trim().slice(0, 64)
    : crypto.randomUUID();
  req.id = reqId;
  res.setHeader("X-Request-Id", reqId);

  const startedAt = Date.now();
  const timer = setTimeout(() => {
    if (!res.headersSent) {
      res.status(503).json({ error: "Request timed out", requestId: reqId });
    }
  }, 30_000);
  timer.unref?.();

  res.on("finish", () => {
    clearTimeout(timer);
    if (process.env.NODE_ENV !== "test") {
      const durationMs = Date.now() - startedAt;
      console.log(
        JSON.stringify({
          level: res.statusCode >= 500 ? "error" : "info",
          requestId: reqId,
          method: req.method,
          path: req.originalUrl?.split("?")[0] ?? req.path,
          status: res.statusCode,
          durationMs,
        })
      );
    }
  });
  next();
});
// TRUST_PROXY: "" (off), a hop count ("1"), "true"/"false", or an IP/CIDR list.
if (config.TRUST_PROXY) {
  const tp = config.TRUST_PROXY.trim();
  app.set("trust proxy", tp === "true" ? true : tp === "false" ? false : /^\d+$/.test(tp) ? Number(tp) : tp);
}
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"],
      },
    },
    crossOriginResourcePolicy: { policy: "same-origin" },
  })
);

const isDev = config.NODE_ENV === "development";
const allowedOrigins = [
  config.CORS_ORIGIN,
  ...(isDev ? ["http://localhost:5173", "http://localhost:8080", "http://localhost:3000"] : []),
].filter(Boolean);

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.includes(origin) || (isDev && origin.startsWith("http://localhost:"))) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    exposedHeaders: ["X-CSRF-Token", "X-Request-Id", "Retry-After"],
    allowedHeaders: ["Content-Type", "Authorization", "X-CSRF-Token", "Idempotency-Key"],
  })
);

app.use(express.json({ limit: "10kb" }));

// Prototype pollution guard: reject bodies that contain __proto__, constructor, or prototype keys
app.use((req, _res, next) => {
  if (req.body && typeof req.body === "object") {
    const dangerous = ["__proto__", "constructor", "prototype"];
    const hasPollution = (obj, depth = 0) => {
      if (depth > 5 || typeof obj !== "object" || obj === null) return false;
      return Object.keys(obj).some((k) => dangerous.includes(k) || hasPollution(obj[k], depth + 1));
    };
    if (hasPollution(req.body)) {
      return _res.status(400).json({ error: "Invalid request" });
    }
  }
  next();
});

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, status: "healthy", uptimeSec: Math.round(process.uptime()) });
});

app.get("/api/ready", async (_req, res) => {
  let dbReady = false;
  try {
    const { error } = await supabase.from("profiles").select("id", { head: true, count: "exact" }).limit(1);
    dbReady = !error;
  } catch {
    dbReady = false;
  }

  const ready = dbReady;
  return res.status(ready ? 200 : 503).json({
    ok: ready,
    checks: {
      database: dbReady ? "ok" : "unavailable",
      rateLimiting: rateLimitConfigSummary.backend,
      blockchainVault: isBlockchainConfigured() ? "configured" : "unconfigured",
      tokenVerification: isTokenConfigured() ? "configured" : "unconfigured",
      treasuryWallet: isTreasuryConfigured() ? "configured" : "unconfigured",
    },
  });
});

app.use("/api/auth", authRoutes);
app.use("/api/user/dashboard", requireAuth, dashboardRouter);
app.use("/api/user/transactions", requireAuth, transactionsRouter);
app.use("/api/user/staking", requireAuth, financialLimiter, stakingRouter);
app.use("/api/user/rewards", requireAuth, rewardsRouter);
app.use("/api/announcements", publicApiLimiter, announcementsRouter);
app.use("/api/user/kyc", requireAuth, kycRouter);
app.use("/api/user/support", requireAuth, supportRouter);
app.use("/api/user/withdrawals", requireAuth, financialLimiter, withdrawalsRouter);
app.use("/api/user/membership", requireAuth, financialLimiter, membershipRouter);
app.use("/api/user/donations", requireAuth, financialLimiter, donationsRouter);
app.use("/api/user/presale", requireAuth, financialLimiter, presaleRouter);
app.use("/api/user/transfers", requireAuth, financialLimiter, transfersRouter);
app.use("/api/user/conversion", requireAuth, financialLimiter, conversionRouter);
app.use("/api/user/vesting", requireAuth, vestingRouter);
app.use("/api/user", userRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api", publicApiLimiter, contentRoutes);
app.use("/api", publicApiLimiter, formRoutes);

// 404 handler
app.use((_req, res) => {
  res.status(404).json({ error: "Not found" });
});

// Error handler — no stack traces in production
app.use((err, _req, res, _next) => {
  if (
    err instanceof SyntaxError &&
    (err.status === 400 || err.type === "entity.parse.failed") &&
    "body" in err
  ) {
    return res.status(400).json({ error: "Malformed JSON" });
  }
  if (err.name === "MulterError") return res.status(400).json({ error: "Invalid upload: " + err.message });
  if (err.status && ((err.status >= 400 && err.status < 500) || err.status === 503)) return res.status(err.status).json({ error: err.message, ...(err.fields ? {fields:err.fields} : {}) });
  console.error("Server error:", err.message);
  return res.status(500).json({ error: "Server error" });
});


export default app;
