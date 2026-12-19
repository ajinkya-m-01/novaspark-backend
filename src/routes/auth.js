import { Router } from "express";
import crypto from "crypto";
import bcrypt from "bcrypt";
import { Resend } from "resend";
import { verifyMessage } from "viem";
import { z } from "zod";
import { isValidPhoneNumber } from "libphonenumber-js";
import { supabase, createAuthClient } from "../supabase.js";
import { requireAuth, optionalAuth, setSessionCookies, clearSessionCookies, parseCookies } from "../middleware/auth.js";
import {
  authLimiter,
  sessionCheckLimiter,
  loginIpLimiter,
  loginAccountLimiter,
  registerLimiter,
  forgotPasswordLimiter,
  walletAuthLimiter,
  otpSendLimiter,
  otpVerifyLimiters,
} from "../middleware/rateLimit.js";
import { RESTRICTED_COUNTRY_CODES } from "../config/restricted-countries.js";
import { config } from "../config.js";

const router = Router();
router.use(authLimiter);

function base64url(buf) {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function generateJWT(
  userId,
  email,
  userMetadata = {},
  { expiresIn = 3600, provider = "email", amrMethod = "password" } = {}
) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const payload = base64url(
    Buffer.from(
      JSON.stringify({
        aud: "authenticated",
        exp: now + expiresIn,
        iat: now,
        iss: "supabase",
        sub: userId,
        email,
        phone: "",
        app_metadata: { provider, providers: [provider] },
        user_metadata: userMetadata,
        role: "authenticated",
        aal: "aal1",
        amr: [{ method: amrMethod, timestamp: now }],
        session_id: crypto.randomUUID(),
        is_anonymous: false,
      })
    )
  );
  const sig = base64url(
    crypto.createHmac("sha256", config.JWT_SECRET).update(`${header}.${payload}`).digest()
  );
  return `${header}.${payload}.${sig}`;
}

const resend = new Resend(config.RESEND_API_KEY);

// Indirection points so tests can run without Resend / a live Supabase auth client.
export const otpMailer = { send: (message) => resend.emails.send(message) };
export const authDeps = { createAuthClient };

/**
 * Revokes every session of the caller (global sign-out) using the token of the current
 * request. Used after a password reset/change so old sessions cannot be reused.
 * Never throws: a revoke failure is logged and the password change still succeeds.
 */
async function revokeAllSessions(req) {
  try {
    const header = req.headers.authorization;
    const token = header?.startsWith("Bearer ")
      ? header.split(" ")[1]
      : parseCookies(req.headers.cookie).nsp_session;
    if (!token) return false;
    const { error } = await supabase.auth.admin.signOut(token, "global");
    if (error) {
      console.warn("session revoke warning:", error.message);
      return false;
    }
    return true;
  } catch (e) {
    console.warn("session revoke warning:", e?.message);
    return false;
  }
}


const OTP_COOLDOWN_MS = 60_000;
const OTP_MAX_ATTEMPTS = 5;

async function recordAuditLog(userId, action, details = {}, ip = null) {
  try {
    await supabase.from("audit_logs").insert({
      user_id: userId || null,
      action,
      details,
      ip_address: ip || null,
    });
  } catch (err) {
    console.warn("Audit log notice:", err?.message);
  }
}

function generateReferralCode() {
  return "NSP-" + crypto.randomBytes(4).toString("hex").toUpperCase();
}

async function generateUniqueUserId() {
  for (let attempt = 0; attempt < 5; attempt++) {
    const uid = "UID" + String(crypto.randomInt(100000, 999999));
    const { data } = await supabase
      .from("profiles")
      .select("id")
      .eq("unique_user_id", uid)
      .maybeSingle();
    if (!data) return uid;
  }
  throw new Error("Could not generate unique user ID");
}

// ─── Schemas ──────────────────────────────────────────────────────────────────

const passwordSchema = z
  .string()
  .min(8, "Password must be at least 8 characters")
  .max(100)
  .refine((v) => /[A-Z]/.test(v), "Password must contain an uppercase letter")
  .refine((v) => /[a-z]/.test(v), "Password must contain a lowercase letter")
  .refine((v) => /[0-9]/.test(v), "Password must contain a number")
  .refine((v) => /[^A-Za-z0-9]/.test(v), "Password must contain a special character");

const registerSchema = z.object({
  displayName: z.string().trim().min(2, "Name must be at least 2 characters").max(50),
  email: z.string().trim().toLowerCase().email("Invalid email address").max(254),
  password: passwordSchema,
  mobileNumber: z
    .string()
    .refine((v) => isValidPhoneNumber(v), "Invalid mobile number (must be E.164 format)"),
  countryCode: z.string().min(2, "Country code required"),
  countryIso2: z.string().length(2).toUpperCase(),
  country: z.string().min(1, "Country name required"),
  timezone: z.string().default("UTC"),
  referralCode: z.string().trim().optional(),
  agreeTerms: z.literal(true, { errorMap: () => ({ message: "You must agree to the terms" }) }),
});

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(1, "Password is required"),
});

const nonceSchema = z.object({
  address: z.string().regex(/^0x[a-fA-F0-9]{40}$/, "Invalid EVM wallet address"),
});

const verifyWalletSchema = z.object({
  address: z.string().regex(/^0x[a-fA-F0-9]{40}$/, "Invalid EVM wallet address"),
  signature: z.string().startsWith("0x", "Invalid signature format"),
  nonce: z.string().min(8).max(64),
  message: z.string().min(1).max(2000),
});

const forgotPasswordSchema = z.object({
  email: z.string().trim().toLowerCase().email("Valid email required").max(254),
});

const resetPasswordSchema = z.object({ password: passwordSchema });

// "registration" is accepted as a legacy alias of "register".
const otpTypeSchema = z
  .enum(["register", "registration", "login", "reset"])
  .transform((t) => (t === "registration" ? "register" : t));

const otpSendSchema = z.object({
  destination: z.string().trim().toLowerCase().email("Valid email required").max(254),
  type: otpTypeSchema,
});

const otpVerifySchema = z.object({
  destination: z.string().trim().toLowerCase().email("Valid email required").max(254),
  code: z.string().length(6).regex(/^\d{6}$/, "Code must be 6 digits"),
  type: otpTypeSchema,
});

// ─── OTP helpers ──────────────────────────────────────────────────────────────
// Creates and emails a one-time code. Returns { throttled, retryAfter } when a code
// was issued less than 60s ago; throws if the email could not be sent.
async function issueOtp(destination, type) {
  const { data: recentOtp } = await supabase
    .from("email_otps")
    .select("created_at")
    .eq("destination", destination)
    .eq("type", type)
    .eq("consumed", false)
    .gt("expires_at", new Date().toISOString())
    .gt("created_at", new Date(Date.now() - OTP_COOLDOWN_MS).toISOString())
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (recentOtp) {
    const createdAt = new Date(recentOtp.created_at).getTime();
    return {
      throttled: true,
      retryAfter: Math.max(1, Math.ceil((createdAt + OTP_COOLDOWN_MS - Date.now()) / 1000)),
    };
  }

  const code = String(crypto.randomInt(100000, 999999));
  const codeHash = await bcrypt.hash(code, 10);
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

  // Invalidate any prior unconsumed OTPs for this destination and type.
  await supabase
    .from("email_otps")
    .update({ consumed: true })
    .eq("destination", destination)
    .eq("type", type)
    .eq("consumed", false);

  const { data: row } = await supabase
    .from("email_otps")
    .insert({ destination, code_hash: codeHash, type, expires_at: expiresAt })
    .select("id")
    .maybeSingle();

  try {
    await otpMailer.send({
      from: config.EMAIL_FROM,
      to: destination,
      subject: "Your verification code",
      html: otpEmailHtml(code),
    });
  } catch (err) {
    // Free the cooldown so the user can retry immediately.
    if (row?.id) await supabase.from("email_otps").update({ consumed: true }).eq("id", row.id);
    throw err;
  }
  return { throttled: false };
}

function otpEmailHtml(code) {
  return `
        <!DOCTYPE html>
        <html>
        <head><meta charset="utf-8"></head>
        <body style="font-family:sans-serif;background:#f9f9f9;margin:0;padding:0;">
          <table width="100%" cellpadding="0" cellspacing="0" style="background:#f9f9f9;padding:40px 0;">
            <tr><td align="center">
              <table width="480" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:8px;padding:40px;border:1px solid #e5e7eb;">
                <tr><td>
                  <h2 style="margin:0 0 24px;font-size:20px;color:#111827;">Verification code</h2>
                  <p style="margin:0 0 24px;color:#374151;font-size:15px;">Use the code below to verify your identity:</p>
                  <div style="text-align:center;margin:32px 0;">
                    <span style="font-size:40px;font-weight:bold;letter-spacing:8px;color:#111827;font-family:monospace;">${code}</span>
                  </div>
                  <p style="margin:0 0 12px;color:#6b7280;font-size:13px;">This code expires in <strong>10 minutes</strong>.</p>
                  <p style="margin:0;color:#6b7280;font-size:13px;">If you did not request this, you can safely ignore this email.</p>
                </td></tr>
              </table>
            </td></tr>
          </table>
        </body>
        </html>
      `;
}

// ─── POST /api/auth/register ───────────────────────────────────────────────────
// Always answers with the same generic body so it cannot be used to discover
// which emails already have an account.
const REGISTER_GENERIC = {
  ok: true,
  verificationRequired: true,
  message: "If the details are valid, we sent a 6-digit verification code to your email.",
};

router.post("/register", registerLimiter, async (req, res) => {
  const result = registerSchema.safeParse(req.body);
  if (!result.success) {
    const fields = {};
    for (const issue of result.error.issues) {
      const k = issue.path[0];
      if (k && !fields[k]) fields[k] = issue.message;
    }
    return res.status(400).json({ error: "Invalid registration input", fields });
  }

  const {
    displayName,
    email,
    password,
    mobileNumber,
    countryCode,
    countryIso2,
    country,
    timezone,
    referralCode,
  } = result.data;

  let createdAuthUserId = null;
  try {
    // Check restricted country
    if (RESTRICTED_COUNTRY_CODES.includes(countryIso2)) {
      return res.status(403).json({ error: "Service not available in your country" });
    }

    // Resolve referral
    let sponsorId = null;
    let validReferredBy = null;
    if (referralCode && typeof referralCode === "string" && referralCode.trim().length > 0) {
      const cleanRef = referralCode.trim().toUpperCase();
      // Reject wildcard characters (%, _) before the case-insensitive lookup.
      if (!/^[A-Z0-9-]{4,16}$/.test(cleanRef)) {
        return res.status(400).json({
          error: "Invalid referral code",
          fields: { referralCode: "Invalid referral code" },
        });
      }
      const { data: referrerProfile, error: refError } = await supabase
        .from("profiles")
        .select("id, referral_code, email")
        .ilike("referral_code", cleanRef)
        .maybeSingle();

      if (refError) {
        console.error("Referral lookup error:", refError);
        return res.status(500).json({ error: "Failed to validate referral code" });
      }

      if (!referrerProfile) {
        return res.status(400).json({
          error: "Invalid referral code",
          fields: { referralCode: "Invalid referral code" },
        });
      }

      if (referrerProfile.email?.toLowerCase() === email.toLowerCase()) {
        return res.status(400).json({
          error: "You cannot use your own referral code",
          fields: { referralCode: "You cannot use your own referral code" },
        });
      }

      sponsorId = referrerProfile.id;
      validReferredBy = referrerProfile.referral_code;
    }

    const uniqueUserId = await generateUniqueUserId();

    // Create the auth user UNVERIFIED. The session is only possible after the OTP
    // marks the email as confirmed.
    const { data: adminData, error: adminError } = await supabase.auth.admin.createUser({
      email,
      password,
      email_confirm: false,
      user_metadata: { display_name: displayName, referred_by: validReferredBy },
    });

    if (adminError) {
      const duplicate =
        adminError.code === "email_exists" ||
        /already (been )?registered/i.test(adminError.message || "");
      if (duplicate) {
        // Same response as a fresh signup; send nothing.
        return res.status(201).json(REGISTER_GENERIC);
      }
      console.error("createUser error:", adminError.message);
      return res.status(400).json({ error: "Unable to create account. Please check your details." });
    }

    const userId = adminData.user.id;
    createdAuthUserId = userId;
    const refCode = generateReferralCode();

    // Insert profile (email_verified defaults to false)
    const { error: profileError } = await supabase.from("profiles").upsert({
      id: userId,
      email,
      display_name: displayName,
      unique_user_id: uniqueUserId,
      referral_code: refCode,
      referred_by: validReferredBy,
      sponsor_id: sponsorId,
      mobile_number: mobileNumber,
      country_code: countryCode,
      country_iso2: countryIso2,
      country,
      timezone,
      is_restricted_country: false,
      status: "active",
    });

    if (profileError) {
      console.error("Profile upsert error:", profileError);
      try {
        await supabase.auth.admin.deleteUser(userId);
      } catch (deleteErr) {
        console.error("Failed to rollback auth user:", deleteErr?.message);
      }
      createdAuthUserId = null;
      return res.status(500).json({ error: "Failed to create account profile" });
    }
    createdAuthUserId = null;

    // Welcome notification
    try {
      await supabase.from("notifications").insert({
        user_id: userId,
        title: `Welcome to ${config.BRAND_NAME}`,
        message: "Your account has been created. Connect your wallet to complete setup.",
        type: "success",
      });
    } catch (e) {
      console.warn("Could not insert welcome notification:", e?.message);
    }

    await recordAuditLog(userId, "auth.register", { email, referralCode: validReferredBy }, req.ip);

    // Email the verification code. A failure here is not fatal: the user can resend.
    try {
      await issueOtp(email, "register");
    } catch (e) {
      console.warn("Could not send registration OTP:", e?.message);
    }

    return res.status(201).json(REGISTER_GENERIC);
  } catch (err) {
    if (createdAuthUserId) {
      try {
        await supabase.auth.admin.deleteUser(createdAuthUserId);
      } catch (deleteErr) {
        console.error("Failed to rollback auth user:", deleteErr?.message);
      }
    }
    console.error("Unexpected error in /register:", err);
    return res.status(500).json({ error: "Failed to create account" });
  }
});

// ─── GET /api/auth/referral/:code ─────────────────────────────────────────────
router.get("/referral/:code", async (req, res) => {
  const raw = String(req.params.code || "").trim().toUpperCase();
  if (!/^[A-Z0-9-]{4,16}$/.test(raw)) {
    return res.json({ valid: false });
  }
  try {
    const { data, error } = await supabase
      .from("profiles")
      .select("id")
      .ilike("referral_code", raw)
      .maybeSingle();
    if (error) {
      return res.status(500).json({ error: "Failed to check referral code" });
    }
    return res.json({ valid: Boolean(data) });
  } catch (err) {
    console.error("Error checking referral code:", err);
    return res.status(500).json({ error: "Failed to check referral code" });
  }
});

// ─── POST /api/auth/login ──────────────────────────────────────────────────────
router.post("/login", loginIpLimiter, loginAccountLimiter, async (req, res) => {
  const result = loginSchema.safeParse(req.body);
  if (!result.success) {
    return res.status(400).json({ error: "Invalid email or password" });
  }

  const { email, password } = result.data;

  try {
    const authClient = authDeps.createAuthClient();
    const { data, error } = await authClient.auth.signInWithPassword({ email, password });

    if (error || !data?.session) {
      await recordAuditLog(null, "auth.login_failed", { email }, req.ip);
      // Supabase only reports "not confirmed" when the password was correct, so this
      // does not reveal whether an arbitrary email has an account.
      if (error?.code === "email_not_confirmed" || error?.message === "Email not confirmed") {
        return res.status(403).json({
          error: "Please verify your email to continue.",
          code: "EMAIL_NOT_VERIFIED",
        });
      }
      return res.status(401).json({ error: "Invalid email or password" });
    }

    if (!data.user?.email_confirmed_at) {
      return res.status(403).json({
        error: "Please verify your email to continue.",
        code: "EMAIL_NOT_VERIFIED",
      });
    }

    const { data: profile } = await supabase
      .from("profiles")
      .select("*")
      .eq("id", data.user.id)
      .single();

    if (profile && profile.status !== "active") {
      return res.status(403).json({
        error: `Account ${profile.status}`,
        status: profile.status,
      });
    }

    await recordAuditLog(data.user.id, "auth.login", { email }, req.ip);
    setSessionCookies(res, data.session.access_token, data.session.expires_in ?? 3600);

    return res.json({
      ok: true,
      session: data.session,
      user: data.user,
      profile: profile
        ? {
            ...profile,
            unique_user_id: profile.unique_user_id,
            status: profile.status,
            country_iso2: profile.country_iso2,
          }
        : null,
    });
  } catch (err) {
    console.error("Unexpected error in /login:", err);
    return res.status(500).json({ error: "Failed to sign in" });
  }
});

// ─── GET /api/auth/me ─────────────────────────────────────────────────────────
router.get("/me", sessionCheckLimiter, requireAuth, async (req, res) => {
  try {
    const { data: profile } = await supabase
      .from("profiles")
      .select("*")
      .eq("id", req.user.id)
      .single();

    const { data: wallets } = await supabase
      .from("wallets")
      .select("id, address, chain_id, is_primary, verified_at")
      .eq("user_id", req.user.id);

    const { count: unreadNotifications } = await supabase
      .from("notifications")
      .select("*", { count: "exact", head: true })
      .eq("user_id", req.user.id)
      .eq("read", false);

    return res.json({
      ok: true,
      user: req.user,
      profile: profile || {
        id: req.user.id,
        email: req.user.email,
        display_name: req.user.user_metadata?.display_name || req.user.email?.split("@")[0],
        referral_code: null,
        status: "active",
      },
      wallets: wallets || [],
      unreadNotifications: unreadNotifications || 0,
    });
  } catch (err) {
    console.error("Error in /me:", err);
    return res.status(500).json({ error: "Failed to fetch user state" });
  }
});

// ─── Nonce store (DB-backed for multi-instance safety) ─────────────────────────
function siweDomain() {
  return new URL(config.FRONTEND_URL).hostname;
}

// The server is the only party that builds the sign-in message.
export function buildSignInMessage({ address, nonce, issuedAt, expiresAt }) {
  return [
    `${siweDomain()} wants you to sign in with your Ethereum account:`,
    address.toLowerCase(),
    "",
    `Sign in to ${config.BRAND_NAME}`,
    "",
    `URI: ${config.FRONTEND_URL}`,
    `Version: 1`,
    `Chain ID: ${config.CHAIN_ID}`,
    `Nonce: ${nonce}`,
    `Issued At: ${issuedAt}`,
    `Expiration Time: ${expiresAt}`,
  ].join("\n");
}

async function saveNonce(address, nonce, issuedAt, expiresAt) {
  const addr = address.toLowerCase();
  const { error } = await supabase
    .from("auth_nonces")
    .insert({ address: addr, nonce, created_at: issuedAt, expires_at: expiresAt });
  if (error) {
    throw new Error(`Failed to store nonce: ${error.message}`);
  }
}

// Single use: atomically delete and return the nonce from the database.
async function getAndConsumeNonce(address, submittedNonce) {
  const addr = address.toLowerCase();
  const { data, error } = await supabase
    .from("auth_nonces")
    .delete()
    .eq("address", addr)
    .eq("nonce", submittedNonce)
    .select("nonce, created_at, expires_at")
    .maybeSingle();

  if (error || !data) return null;
  const expiresAt = new Date(data.expires_at).toISOString();
  if (new Date(expiresAt).getTime() <= Date.now()) return null;
  return {
    nonce: data.nonce,
    issuedAt: new Date(data.created_at).toISOString(),
    expiresAt,
  };
}

// ─── POST /api/auth/nonce ─────────────────────────────────────────────────────
router.post("/nonce", walletAuthLimiter, async (req, res) => {
  const result = nonceSchema.safeParse(req.body);
  if (!result.success) {
    return res.status(400).json({ error: "Valid 0x wallet address required" });
  }

  const address = result.data.address.toLowerCase();
  const nonce = crypto.randomUUID();
  const issuedAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

  try {
    await saveNonce(address, nonce, issuedAt, expiresAt);
  } catch (err) {
    console.error("Nonce save error:", err.message);
    return res.status(500).json({ error: "Failed to generate sign-in nonce" });
  }

  const message = buildSignInMessage({ address, nonce, issuedAt, expiresAt });
  return res.json({ ok: true, nonce, message, expiresAt });
});

// ─── POST /api/auth/verify-wallet ─────────────────────────────────────────────
router.post("/verify-wallet", walletAuthLimiter, optionalAuth, async (req, res) => {
  const result = verifyWalletSchema.safeParse(req.body);
  if (!result.success) {
    return res.status(400).json({ error: "Valid address, nonce, message and signature required" });
  }

  const address = result.data.address.toLowerCase();
  const { signature, message: signedMessage, nonce } = result.data;

  try {
    const record = await getAndConsumeNonce(address, nonce);
    if (!record) {
      return res.status(400).json({ error: "Session expired. Please request a new nonce." });
    }

    // Rebuild server-side from the stored nonce/domain/expiry and require an exact match.
    const expectedMessage = buildSignInMessage({ address, ...record });
    if (signedMessage !== expectedMessage) {
      return res.status(400).json({ error: "Sign-in message does not match nonce, domain or expiry" });
    }

    const isValid = await verifyMessage({
      address,
      message: expectedMessage,
      signature,
    });

    if (!isValid) {
      return res.status(400).json({ error: "Cryptographic signature verification failed" });
    }

    const { data: existingWallet } = await supabase
      .from("wallets")
      .select("id, user_id, address")
      .eq("address", address)
      .maybeSingle();

    if (existingWallet && req.user?.id && existingWallet.user_id !== req.user.id) {
      return res.status(409).json({
        error: "This wallet address is already linked to another account.",
      });
    }

    let targetUserId = req.user?.id;
    let session = null;
    let user = req.user || null;
    let walletProfile = null;

    if (!targetUserId) {
      const walletEmail = `${address}@wallet.${siweDomain()}`;
      let walletUserId = existingWallet?.user_id || null;

      if (!walletUserId) {
        // Random password, never derived from public data and never stored by us.
        const displayName = `Wallet ${address.slice(0, 6)}...${address.slice(-4)}`;
        const { data: createData, error: createErr } = await supabase.auth.admin.createUser({
          email: walletEmail,
          password: crypto.randomBytes(32).toString("base64url"),
          email_confirm: true,
          user_metadata: {
            display_name: displayName,
            wallet_address: address,
          },
        });
        if (createErr || !createData?.user) {
          console.error("Wallet user creation failed:", createErr?.message);
          return res.status(500).json({ error: "Failed to verify signature" });
        }
        walletUserId = createData.user.id;
        user = createData.user;

        const { error: ensureErr } = await supabase.rpc("ensure_wallet_user_profile", {
          p_user_id: walletUserId,
          p_wallet_address: address,
          p_chain_id: config.CHAIN_ID,
          p_referred_by: null,
        });

        if (ensureErr) {
          console.error("Wallet profile creation failed:", ensureErr.message);
          try {
            await supabase.auth.admin.deleteUser(walletUserId);
          } catch (delErr) {
            console.error("Failed to rollback wallet auth user:", delErr?.message);
          }
          if ((ensureErr.message || "").includes("WALLET_ALREADY_LINKED")) {
            return res.status(409).json({ error: "This wallet address is already linked to another account." });
          }
          return res.status(500).json({ error: "Failed to create account profile" });
        }
      } else {
        const { data: found } = await supabase.auth.admin.getUserById(walletUserId);
        user = found?.user || null;
        if (!user) return res.status(500).json({ error: "Failed to verify signature" });
      }

      targetUserId = walletUserId;
    }

    // Check account status BEFORE issuing session or updating wallets
    if (targetUserId) {
      if (!walletProfile) {
        const { data: profile, error: profileErr } = await supabase
          .from("profiles")
          .select("*")
          .eq("id", targetUserId)
          .maybeSingle();

        if (profileErr) {
          console.error("Wallet profile lookup error:", profileErr.message);
          return res.status(500).json({ error: "Failed to verify account status" });
        }
        walletProfile = profile;
      }

      if (walletProfile && walletProfile.status !== "active") {
        return res.status(403).json({
          error: `Account ${walletProfile.status}`,
          status: walletProfile.status,
        });
      }

      const { error: linkErr } = await supabase.rpc("ensure_wallet_user_profile", {
        p_user_id: targetUserId,
        p_wallet_address: address,
        p_chain_id: config.CHAIN_ID,
        p_referred_by: null,
      });
      if (linkErr) {
        if ((linkErr.message || "").includes("WALLET_ALREADY_LINKED")) {
          return res.status(409).json({ error: "This wallet address is already linked to another account." });
        }
        console.warn("Could not upsert wallet record:", linkErr.message);
      }

      if (!req.user?.id) {
        const walletEmail = `${address}@wallet.${siweDomain()}`;
        // Signature proves ownership: issue our own session token (no password login).
        const token = generateJWT(user.id, user.email || walletEmail, user.user_metadata || {}, {
          provider: "wallet",
          amrMethod: "siwe",
        });
        session = { access_token: token, token_type: "bearer", expires_in: 3600 };
        setSessionCookies(res, token, 3600);
      }

      await recordAuditLog(targetUserId, "wallet.verify", { address }, req.ip);
    }

    return res.json({ ok: true, address, verified: true, session, user, profile: walletProfile });
  } catch (err) {
    console.error("Error verifying wallet signature:", err);
    return res.status(500).json({ error: "Failed to verify signature" });
  }
});

// ─── POST /api/auth/otp/send ──────────────────────────────────────────────────
// Behaves the same for every address (no account lookup), so it cannot be used to
// find out who is registered.
router.post("/otp/send", otpSendLimiter, async (req, res) => {
  const result = otpSendSchema.safeParse(req.body);
  if (!result.success) {
    return res.status(400).json({ error: result.error.issues[0]?.message || "Invalid input" });
  }

  const { destination, type } = result.data;

  try {
    const outcome = await issueOtp(destination, type);
    if (outcome.throttled) {
      return res.status(429).json({
        error: "Please wait before requesting another code",
        retryAfter: outcome.retryAfter,
      });
    }
    return res.json({ success: true, expiresIn: 600 });
  } catch (err) {
    console.error("Error in /otp/send:", err?.message);
    return res.status(500).json({ error: "Failed to send verification code" });
  }
});

// ─── POST /api/auth/otp/verify ─────────────────────────────────────────────────
router.post("/otp/verify", ...otpVerifyLimiters, async (req, res) => {
  const result = otpVerifySchema.safeParse(req.body);
  if (!result.success) {
    return res.status(400).json({ error: result.error.issues[0]?.message || "Invalid input" });
  }

  const { destination, code, type } = result.data;

  try {
    const { data: claim, error: claimErr } = await supabase.rpc("otp_claim_attempt", {
      p_destination: destination,
      p_type: type,
      p_max_attempts: OTP_MAX_ATTEMPTS,
    });

    if (claimErr) {
      console.error("OTP claim attempt error:", claimErr.message);
      return res.status(500).json({ error: "Failed to verify code" });
    }

    if (!claim?.found) {
      return res.status(400).json({ error: "No active OTP found. Please request a new code." });
    }

    if (claim.locked) {
      return res.status(429).json({ error: "Too many attempts. Please request a new code." });
    }

    const match = await bcrypt.compare(code, claim.code_hash);
    if (!match) {
      return res
        .status(400)
        .json({ error: "Invalid code", attemptsRemaining: claim.attempts_remaining });
    }

    const { data: consumed, error: consumeErr } = await supabase.rpc("otp_consume", {
      p_otp_id: claim.otp_id,
    });

    if (consumeErr) {
      console.error("OTP consume error:", consumeErr.message);
      return res.status(500).json({ error: "Failed to verify code" });
    }
    if (!consumed) {
      return res.status(409).json({ error: "Verification code already used" });
    }

    if (type === "register") {
      // Profiles share their id with the auth user, so this is an exact lookup (no listUsers).
      const { data: profile } = await supabase
        .from("profiles")
        .select("id")
        .eq("email", destination)
        .maybeSingle();
      if (!profile) {
        return res.status(400).json({ error: "No active OTP found. Please request a new code." });
      }

      const { error: confirmError } = await supabase.auth.admin.updateUserById(profile.id, {
        email_confirm: true,
      });
      if (confirmError) {
        console.error("Could not confirm email:", confirmError.message);
        return res.status(500).json({ error: "Failed to verify code" });
      }
      await supabase
        .from("profiles")
        .update({ email_verified: true, email_verified_at: new Date().toISOString() })
        .eq("id", profile.id);
      await recordAuditLog(profile.id, "auth.email_verified", { email: destination }, req.ip);
      return res.json({ verified: true });
    }

    if (type === "login") {
      const { data: profile, error: profileErr } = await supabase
        .from("profiles")
        .select("*")
        .eq("email", destination)
        .maybeSingle();
      if (profileErr) {
        return res.status(500).json({ error: "Failed to verify code" });
      }
      if (!profile) {
        return res.status(400).json({ error: "No active OTP found. Please request a new code." });
      }
      if (profile.status !== "active") {
        return res.status(403).json({ error: `Account ${profile.status}`, status: profile.status });
      }
      if (!profile.email_verified) {
        return res.status(403).json({
          error: "Please verify your email to continue.",
          code: "EMAIL_NOT_VERIFIED",
        });
      }
      const token = generateJWT(
        profile.id,
        profile.email || destination,
        { display_name: profile.display_name },
        { provider: "email", amrMethod: "otp" }
      );
      const session = { access_token: token, token_type: "bearer", expires_in: 3600 };
      await recordAuditLog(profile.id, "auth.otp_login", { email: destination }, req.ip);
      return res.json({
        verified: true,
        ok: true,
        session,
        user: { id: profile.id, email: profile.email || destination },
        profile,
      });
    }

    if (type === "reset") {
      const { data: profile, error: profileErr } = await supabase
        .from("profiles")
        .select("id, email, display_name, status")
        .eq("email", destination)
        .maybeSingle();
      if (profileErr) {
        return res.status(500).json({ error: "Failed to verify code" });
      }
      if (!profile) {
        return res.status(400).json({ error: "No active OTP found. Please request a new code." });
      }
      if (profile.status !== "active") {
        return res.status(403).json({ error: `Account ${profile.status}`, status: profile.status });
      }
      const resetToken = generateJWT(
        profile.id,
        profile.email || destination,
        { display_name: profile.display_name },
        { expiresIn: 600, provider: "email", amrMethod: "otp" }
      );
      const session = { access_token: resetToken, token_type: "bearer", expires_in: 600 };
      await recordAuditLog(profile.id, "auth.otp_reset_verified", { email: destination }, req.ip);
      return res.json({ verified: true, ok: true, session, resetToken });
    }

    return res.json({ verified: true });
  } catch (err) {
    console.error("Error in /otp/verify:", err?.message);
    return res.status(500).json({ error: "Failed to verify code" });
  }
});

// ─── POST /api/auth/forgot-password ───────────────────────────────────────────
router.post("/forgot-password", forgotPasswordLimiter, async (req, res) => {
  const parsed = forgotPasswordSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "A valid email is required" });
  }
  const { email } = parsed.data;
  try {
    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: `${config.FRONTEND_URL}/reset-password`,
    });
    if (error) {
      console.warn("resetPasswordForEmail warning:", error.message);
      if (error.status === 429 || error.message?.toLowerCase().includes("rate limit")) {
        return res.status(429).json({ error: "Too many reset requests. Please wait before trying again." });
      }
    }
    await recordAuditLog(null, "auth.forgot_password", { email }, req.ip);
    return res.json({
      ok: true,
      message: "If an account with that email exists, you will receive a reset link shortly.",
    });
  } catch (err) {
    console.error("Error in /forgot-password:", err);
    return res.status(500).json({ error: "Failed to initiate password reset" });
  }
});

// ─── POST /api/auth/reset-password ────────────────────────────────────────────
router.post("/reset-password", requireAuth, async (req, res) => {
  const parsed = resetPasswordSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid password" });
  }
  const { password } = parsed.data;
  try {
    const { error } = await supabase.auth.admin.updateUserById(req.user.id, { password });
    if (error) {
      return res.status(400).json({ error: "Failed to update password" });
    }
    await recordAuditLog(req.user.id, "auth.reset_password", {}, req.ip);
    const sessionsRevoked = await revokeAllSessions(req);
    clearSessionCookies(res);
    return res.json({ ok: true, sessionsRevoked, message: "Password updated successfully. Please sign in again." });
  } catch (err) {
    console.error("Error in /reset-password:", err);
    return res.status(500).json({ error: "Failed to update password" });
  }
});

// ─── POST /api/auth/change-password ───────────────────────────────────────────
const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, "Current password is required"),
  newPassword: passwordSchema,
});

router.post("/change-password", requireAuth, async (req, res) => {
  const parsed = changePasswordSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid input" });
  }
  const { currentPassword, newPassword } = parsed.data;
  try {
    const authClient = authDeps.createAuthClient();
    const { error: verifyErr } = await authClient.auth.signInWithPassword({
      email: req.user.email,
      password: currentPassword,
    });
    if (verifyErr) {
      return res.status(401).json({ error: "Current password is incorrect" });
    }

    const { error: updateErr } = await supabase.auth.admin.updateUserById(req.user.id, {
      password: newPassword,
    });
    if (updateErr) {
      return res.status(400).json({ error: "Failed to update password" });
    }
    await recordAuditLog(req.user.id, "auth.change_password", {}, req.ip);
    const sessionsRevoked = await revokeAllSessions(req);
    clearSessionCookies(res);
    return res.json({ ok: true, sessionsRevoked, message: "Password updated successfully. Please sign in again." });
  } catch (err) {
    console.error("Error in /change-password:", err);
    return res.status(500).json({ error: "Failed to update password" });
  }
});

// ─── POST /api/auth/reauthenticate ────────────────────────────────────────────
const reauthSchema = z.object({
  currentPassword: z.string().min(1, "Current password is required"),
});

router.post("/reauthenticate", requireAuth, async (req, res) => {
  const parsed = reauthSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid input" });
  }
  try {
    const authClient = authDeps.createAuthClient();
    const { error: verifyErr } = await authClient.auth.signInWithPassword({
      email: req.user.email,
      password: parsed.data.currentPassword,
    });
    if (verifyErr) {
      await recordAuditLog(req.user.id, "auth.reauthenticate_failed", {}, req.ip);
      return res.status(401).json({ error: "Current password is incorrect" });
    }
    const reauthToken = generateJWT(
      req.user.id,
      req.user.email,
      { reauth: true },
      { expiresIn: 300, amrMethod: "reauth" }
    );
    await recordAuditLog(req.user.id, "auth.reauthenticate", {}, req.ip);
    return res.json({ ok: true, reauthToken, expiresIn: 300 });
  } catch (err) {
    console.error("Error in /reauthenticate:", err);
    return res.status(500).json({ error: "Reauthentication failed" });
  }
});

// ─── POST /api/auth/logout-all ────────────────────────────────────────────────
router.post("/logout-all", requireAuth, async (req, res) => {
  try {
    await revokeAllSessions(req);
    await recordAuditLog(req.user.id, "auth.logout_all", {}, req.ip);
  } catch (e) {
    console.warn("logout-all warning:", e?.message);
  }
  clearSessionCookies(res);
  return res.json({ ok: true });
});

// ─── POST /api/auth/logout ─────────────────────────────────────────────────────
router.post("/logout", optionalAuth, async (req, res) => {
  if (req.user?.id) {
    try {
      await supabase.auth.admin.signOut(req.user.id);
    } catch (e) {
      console.warn("signOut warning:", e?.message);
    }
    await recordAuditLog(req.user.id, "auth.logout", {}, req.ip);
  }
  clearSessionCookies(res);
  return res.json({ ok: true });
});

export default router;
