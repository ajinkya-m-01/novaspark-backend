import { rateLimit, ipKeyGenerator } from "express-rate-limit";

export const contactLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many messages. Try again in an hour." },
});

export const subscribeLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests. Try again in an hour." },
});

export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: process.env.NODE_ENV === "development" ? 10000 : 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many authentication attempts. Please try again in 15 minutes." },
});

export const otpSendLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 3,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many code requests. Please try again in 15 minutes." },
});

// OTP verification: one limiter per IP and one per target email, so a single
// address cannot be hammered from many IPs and one IP cannot sweep many addresses.
export const otpVerifyIpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: process.env.NODE_ENV === "development" ? 10000 : 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many verification attempts. Please try again in 15 minutes." },
});

export const otpVerifyEmailLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: process.env.NODE_ENV === "development" ? 10000 : 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => {
    const dest = req.body?.destination;
    return typeof dest === "string" && dest.trim()
      ? `email:${dest.trim().toLowerCase()}`
      : ipKeyGenerator(req.ip);
  },
  message: { error: "Too many verification attempts. Please try again in 15 minutes." },
});

export const otpVerifyLimiters = [otpVerifyIpLimiter, otpVerifyEmailLimiter];
