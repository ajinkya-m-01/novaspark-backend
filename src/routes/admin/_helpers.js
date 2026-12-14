import rateLimit from "express-rate-limit";
import { supabase } from "../../supabase.js";

export const MAX_LIMIT = 100;

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value) {
  return typeof value === "string" && UUID_RE.test(value);
}

/**
 * Middleware that validates a route parameter is a valid UUID v1-v5 string.
 */
export function validateUuidParam(paramName = "id") {
  return (req, res, next) => {
    if (!isValidUuid(req.params[paramName])) {
      return res.status(400).json({ error: `Invalid ${paramName} format` });
    }
    next();
  };
}

/**
 * Strips PostgREST filter-syntax characters (commas, parens, wildcards) from search strings
 * before interpolating into `.or(...)` filters.
 */
export function sanitizeSearch(raw) {
  if (typeof raw !== "string") return "";
  return raw.replace(/[,()%*\\]/g, " ").trim();
}

/**
 * Escapes HTML special characters for safe interpolation into email templates.
 */
export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Role-based permission matrix for the admin panel.
 * `admin` (or `is_admin === true`) has full wildcard access (`*`).
 * `moderator` has scoped read and operational review permissions.
 */
export const ROLE_PERMISSIONS = Object.freeze({
  admin: ["*"],
  moderator: [
    "dashboard:read",
    "users:read",
    "kyc:read",
    "kyc:review",
    "support:read",
    "support:write",
    "content:read",
    "content:write",
    "audit:read",
  ],
  user: [],
});

/**
 * Checks whether an authenticated user is active and holds the requested permission.
 */
export function hasPermission(user, permission) {
  if (!user) return false;
  if (user.status && user.status !== "active") return false;
  if (user.is_admin === true || user.role === "admin") return true;
  const perms = ROLE_PERMISSIONS[user.role] ?? [];
  return perms.includes("*") || perms.includes(permission);
}

/**
 * Express middleware enforcing server-side role/permission checks and active admin status.
 */
export function requirePermission(permission) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: "Authentication required" });
    }
    if (req.user.status && req.user.status !== "active") {
      return res.status(403).json({ error: "Account is not active" });
    }
    if (!hasPermission(req.user, permission)) {
      return res.status(403).json({ error: "Insufficient permissions" });
    }
    next();
  };
}

export function adminLimiter(max = 60) {
  return rateLimit({
    windowMs: 60_000,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, res) => res.status(429).json({ error: "Too many requests" }),
  });
}

export async function recordAdminAudit(adminId, action, { targetUserId = null, reason = null, metadata = null } = {}) {
  try {
    await supabase.from("admin_audit_log").insert({
      admin_id: adminId,
      action,
      target_user_id: targetUserId,
      reason,
      metadata,
    });
  } catch (err) {
    console.warn("Admin audit log notice:", err?.message);
  }
}

export function parseFieldErrors(zodError) {
  const fields = {};
  for (const issue of zodError.issues) {
    const k = issue.path[0];
    if (k && !fields[k]) fields[k] = issue.message;
  }
  return fields;
}
