import { fail } from "./user-panel.js";

const KEY_RE = /^[A-Za-z0-9._:\-]{8,128}$/;

/** Reads and validates the mandatory `Idempotency-Key` header for money-moving requests. */
export function requireIdempotencyKey(req) {
  const raw = req.headers["idempotency-key"];
  const key = Array.isArray(raw) ? raw[0] : raw;
  if (typeof key !== "string" || !KEY_RE.test(key.trim())) {
    fail(400, "Idempotency-Key header is required (8-128 URL-safe characters)");
  }
  return key.trim();
}
