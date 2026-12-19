import crypto from "crypto";
import { supabase } from "../supabase.js";
import { config } from "../config.js";

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function parseCookies(cookieHeader) {
  const out = {};
  if (typeof cookieHeader !== "string" || !cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/** SameSite=None is only valid together with Secure, so it forces Secure on. */
function cookieFlags() {
  const sameSite = config.COOKIE_SAMESITE;
  const secure = config.NODE_ENV === "production" || sameSite === "none";
  return { sameSite, secure };
}

export function setSessionCookies(res, accessToken, maxAgeSec = 3600) {
  if (!accessToken || typeof res?.cookie !== "function") return;
  const { sameSite, secure } = cookieFlags();
  const csrfToken = crypto.randomBytes(24).toString("base64url");
  // Cross-site frontends cannot read the csrf cookie, so the token is also returned as a header.
  res.setHeader("X-CSRF-Token", csrfToken);
  res.cookie("nsp_session", accessToken, {
    httpOnly: true,
    secure,
    sameSite,
    path: "/",
    maxAge: maxAgeSec * 1000,
  });
  res.cookie("nsp_csrf", csrfToken, {
    httpOnly: false,
    secure,
    sameSite,
    path: "/",
    maxAge: maxAgeSec * 1000,
  });
}

export function clearSessionCookies(res) {
  if (typeof res?.clearCookie !== "function") return;
  const { sameSite, secure } = cookieFlags();
  res.clearCookie("nsp_session", { httpOnly: true, secure, sameSite, path: "/" });
  res.clearCookie("nsp_csrf", { httpOnly: false, secure, sameSite, path: "/" });
}

function extractAuthToken(req) {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    return { token: authHeader.split(" ")[1], viaCookie: false };
  }
  const cookies = parseCookies(req.headers.cookie);
  if (cookies.nsp_session) {
    return { token: cookies.nsp_session, viaCookie: true, csrfCookie: cookies.nsp_csrf };
  }
  return { token: null, viaCookie: false };
}

export async function requireAuth(req, res, next) {
  const { token, viaCookie, csrfCookie } = extractAuthToken(req);
  if (!token) {
    return res.status(401).json({ error: "Authentication required" });
  }

  if (viaCookie && csrfCookie && typeof res.setHeader === "function") {
    res.setHeader("X-CSRF-Token", csrfCookie);
  }

  if (viaCookie && MUTATING_METHODS.has(req.method.toUpperCase())) {
    const csrfHeader = req.headers["x-csrf-token"];
    if (!safeEqual(csrfHeader, csrfCookie)) {
      return res.status(403).json({ error: "Invalid CSRF token" });
    }
  }
  try {
    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data?.user) {
      return res.status(401).json({ error: "Invalid or expired session" });
    }

    const { data: profile, error: profileError } = await supabase
      .from("profiles")
      .select("status, is_admin, role, unique_user_id, country_iso2")
      .eq("id", data.user.id)
      .maybeSingle();

    if (profileError) {
      console.error("Auth middleware profile error:", profileError.message);
      return res.status(500).json({ error: "Failed to verify account status" });
    }

    if (profile && profile.status !== "active") {
      return res.status(403).json({
        error: `Account ${profile.status}`,
        status: profile.status,
      });
    }

    req.user = {
      id: data.user.id,
      email: data.user.email,
      status: profile?.status ?? "active",
      is_admin: profile?.is_admin ?? false,
      role: profile?.role ?? "user",
      unique_user_id: profile?.unique_user_id ?? null,
      country_iso2: profile?.country_iso2 ?? null,
    };
    next();
  } catch (err) {
    console.error("Auth middleware error:", err);
    return res.status(401).json({ error: "Authentication failed" });
  }
}

export async function requireAdmin(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: "Authentication required" });
  }
  if (!req.user.is_admin && req.user.role !== "admin") {
    return res.status(403).json({ error: "Admin access required" });
  }
  next();
}

export async function requireStaff(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: "Authentication required" });
  }
  if (!req.user.is_admin && req.user.role !== "admin" && req.user.role !== "moderator") {
    return res.status(403).json({ error: "Admin or moderator access required" });
  }
  next();
}

export async function optionalAuth(req, res, next) {
  const { token } = extractAuthToken(req);
  if (!token) {
    return next();
  }

  try {
    const { data } = await supabase.auth.getUser(token);
    if (data?.user) {
      req.user = data.user;
    }
  } catch {
    // optional auth continues even if token fails
  }
  next();
}
