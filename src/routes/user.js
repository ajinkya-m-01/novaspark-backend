import { Router } from "express";
import crypto from "crypto";
import { z } from "zod";
import { isValidPhoneNumber } from "libphonenumber-js";
import { supabase } from "../supabase.js";
import { config } from "../config.js";
import { requireAuth } from "../middleware/auth.js";

import { route, validate, checked, idParams, pagination, userLimiter, getUserBalance } from "../lib/user-panel.js";
import { decimal, sum, units } from "../lib/amounts.js";
import { notifyUser } from "../lib/notify.js";
import { loadCompensationState, summarizeCompensation } from "../lib/seven-level-flags.js";
import { isTokenConfigured, isTreasuryConfigured, isTxHashAlreadyUsed, verifyTokenTransfer } from "../lib/blockchain.js";
const router = Router();
router.use(requireAuth);

export function maskDisplayName(name) {
  if (!name) return "Member";
  const clean = name.trim();
  if (clean.length <= 2) return clean[0] + "*";
  if (clean.includes("@")) {
    const [local, domain] = clean.split("@");
    return local.slice(0, 2) + "***@" + domain;
  }
  const digits = clean.replace(/[\s\-()]/g, "");
  if (/^\+?\d{7,15}$/.test(digits)) {
    return digits.slice(0, 3) + "****" + digits.slice(-2);
  }
  if (clean.includes(" ")) {
    const parts = clean.split(/\s+/);
    return parts[0].slice(0, 2) + "*** " + (parts[1] ? parts[1][0] + "." : "");
  }
  return clean.slice(0, 2) + "***" + clean.slice(-1);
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

// ─── GET /api/user/profile ─────────────────────────────────────────────────────
router.get("/profile", async (req, res) => {
  try {
    const { data: profile, error } = await supabase
      .from("profiles")
      .select("*")
      .eq("id", req.user.id)
      .maybeSingle();

    if (error) {
      console.error("Error in GET /profile:", error.message);
      return res.status(500).json({ error: "Failed to load profile" });
    }

    if (!profile) {
      const newRefCode = "NSP-" + crypto.randomBytes(4).toString("hex").toUpperCase();
      const uniqueUserId = await generateUniqueUserId();
      const defaultName =
        req.user.user_metadata?.display_name ||
        req.user.email?.split("@")[0] ||
        "Member";
      const { data: createdProfile, error: createErr } = await supabase
        .from("profiles")
        .upsert({
          id: req.user.id,
          email: req.user.email,
          display_name: defaultName,
          unique_user_id: uniqueUserId,
          referral_code: newRefCode,
          status: "active",
        })
        .select()
        .single();
      if (createErr) {
        console.error("Error creating fallback profile:", createErr.message);
        return res.status(500).json({ error: "Failed to load profile" });
      }
      return res.json({ ok: true, profile: createdProfile, referralCount: 0 });
    }

    const { count: referralCount } = await supabase
      .from("profiles")
      .select("*", { count: "exact", head: true })
      .eq("sponsor_id", req.user.id);

    return res.json({ ok: true, profile, referralCount: referralCount || 0 });
  } catch (err) {
    console.error("Error in GET /profile:", err);
    return res.status(500).json({ error: "Failed to load profile" });
  }
});

// ─── PATCH /api/user/profile ───────────────────────────────────────────────────
const updateProfileSchema = z
  .object({
    displayName: z
      .string()
      .trim()
      .min(2, "Name must be at least 2 characters")
      .max(50)
      .optional(),
    country: z.string().trim().min(1).max(100).optional(),
    mobileNumber: z
      .string()
      .refine((v) => isValidPhoneNumber(v), "Invalid mobile number (E.164 format required)")
      .optional(),
    timezone: z.string().trim().min(1).max(100).optional(),
  })
  .strict();

router.patch("/profile", async (req, res) => {
  const result = updateProfileSchema.safeParse(req.body);
  if (!result.success) {
    const fields = {};
    for (const issue of result.error.issues) {
      const k = issue.path[0];
      if (k && !fields[k]) fields[k] = issue.message;
    }
    return res.status(400).json({ error: "Invalid profile data", fields });
  }

  const updates = {};
  if (result.data.displayName !== undefined) updates.display_name = result.data.displayName;
  if (result.data.country !== undefined) updates.country = result.data.country;
  if (result.data.mobileNumber !== undefined) updates.mobile_number = result.data.mobileNumber;
  if (result.data.timezone !== undefined) updates.timezone = result.data.timezone;
  updates.updated_at = new Date().toISOString();

  try {
    const { data: updated, error } = await supabase
      .from("profiles")
      .update(updates)
      .eq("id", req.user.id)
      .select("*")
      .single();

    if (error) {
      console.error("Error updating profile:", error);
      return res.status(500).json({ error: "Could not update profile" });
    }

    return res.json({ ok: true, displayName: updated.display_name, profile: updated });
  } catch (err) {
    console.error("Error in PATCH /profile:", err);
    return res.status(500).json({ error: "Server error updating profile" });
  }
});

// ─── GET /api/user/wallets ─────────────────────────────────────────────────────
router.get("/wallets", async (req, res) => {
  try {
    const { data: wallets, error } = await supabase
      .from("wallets")
      .select("*")
      .eq("user_id", req.user.id)
      .order("created_at", { ascending: false });

    if (error) {
      console.error("Wallets query error:", error.message);
      return res.status(500).json({ error: "Failed to load wallets" });
    }
    return res.json({ ok: true, wallets: wallets || [] });
  } catch (err) {
    console.error("Wallets error:", err);
    return res.status(500).json({ error: "Failed to load wallets" });
  }
});

// ─── PATCH /api/user/wallets/:id/primary ──────────────────────────────────────
router.patch("/wallets/:id/primary", route(async (req, res) => {
  const { id } = validate(idParams, req.params);
  const { data: updated, error } = await supabase.rpc("switch_primary_wallet", {
    p_user_id: req.user.id,
    p_wallet_id: id,
  });

  if (error) {
    if (error.code === "P0002" || /WALLET_NOT_FOUND/i.test(error.message ?? "")) {
      return res.status(404).json({ error: "Wallet not found" });
    }
    throw error;
  }

  return res.json({ ok: true, wallet: updated });
}));

// ─── POST /api/user/wallets/deposit-verify ────────────────────────────────────
const depositVerifySchema = z.object({
  txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/, "Invalid transaction hash"),
  walletAddress: z.string().regex(/^0x[0-9a-fA-F]{40}$/, "Invalid wallet address"),
  chainId: z.coerce.number().int().positive().default(config.CHAIN_ID),
  symbol: z.string().trim().min(1).max(20).default("TOKEN"),
}).strict();

router.get("/wallets/deposit-config", route(async (_req, res) => {
  const configured = isTreasuryConfigured() && isTokenConfigured();
  res.json({
    ok: true,
    configured,
    chainId: config.CHAIN_ID,
    tokenAddress: configured ? config.TOKEN_CONTRACT_ADDRESS : null,
    depositAddress: configured ? config.TREASURY_WALLET_ADDRESS : null,
    confirmationsRequired: config.CONFIRMATIONS_REQUIRED,
  });
}));

router.post("/wallets/deposit-verify", route(async (req, res) => {
  const { txHash, walletAddress, chainId, symbol } = validate(depositVerifySchema, req.body);
  if (!isTreasuryConfigured()) {
    return res.status(503).json({ error: "On-chain deposit verification is not configured" });
  }
  if (chainId !== config.CHAIN_ID) {
    return res.status(400).json({ error: `Chain ID mismatch (expected ${config.CHAIN_ID})` });
  }

  const { data: walletRow } = checked(
    await supabase
      .from("wallets")
      .select("id")
      .eq("user_id", req.user.id)
      .ilike("address", walletAddress)
      .maybeSingle()
  );
  if (!walletRow) {
    return res.status(403).json({ error: "Wallet address is not linked to your account" });
  }

  if (await isTxHashAlreadyUsed(supabase, txHash)) {
    return res.status(409).json({ error: "Transaction hash has already been used" });
  }

  const { amountFormatted, confirmations } = await verifyTokenTransfer({
    txHash,
    expectedSender: walletAddress,
    expectedRecipient: config.TREASURY_WALLET_ADDRESS,
  });

  if (units(amountFormatted) <= 0n) {
    return res.status(400).json({ error: "Deposit amount must be greater than 0" });
  }

  const { data: ledgerEntry, error: ledgerErr } = await supabase.rpc("ledger_credit_deposit", {
    p_user_id: req.user.id,
    p_amount: amountFormatted,
    p_tx_hash: txHash.toLowerCase(),
    p_symbol: symbol,
    p_chain_id: chainId,
    p_note: `Verified on-chain deposit (${confirmations} confirmations)`,
    p_admin_id: null,
  });

  if (ledgerErr) {
    if (ledgerErr.code === "23505") {
      return res.status(409).json({ error: "Deposit transaction has already been credited" });
    }
    throw ledgerErr;
  }

  await notifyUser(supabase, {
    userId: req.user.id,
    title: "Deposit credited",
    message: `Your on-chain deposit of ${amountFormatted} ${symbol} was verified and credited to your balance.`,
    type: "transaction",
    link: "/wallet",
  });

  return res.status(201).json({
    ok: true,
    confirmations,
    amount: amountFormatted,
    symbol,
    entry: ledgerEntry,
  });
}));

// ─── DELETE /api/user/wallets/:id ─────────────────────────────────────────────
router.delete("/wallets/:id", route(async (req, res) => {
  const { id } = validate(idParams, req.params);
  const { data: deleted } = checked(
    await supabase
      .from("wallets")
      .delete()
      .eq("id", id)
      .eq("user_id", req.user.id)
      .select("id")
      .maybeSingle()
  );
  if (!deleted) {
    return res.status(404).json({ error: "Wallet not found" });
  }
  return res.json({ ok: true });
}));

// ─── GET /api/user/notifications ──────────────────────────────────────────────
router.get("/notifications", async (req, res) => {
  const parsed = z.object({
    type: z.string().min(1).max(50).optional(),
    unread_only: z.enum(["true", "false"]).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  }).safeParse(req.query);

  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid query parameters" });
  }

  const { type, unread_only, page, limit } = parsed.data;
  const offset = (page - 1) * limit;

  try {
    let query = supabase
      .from("notifications")
      .select("id, title, message, type, read, created_at, link, link_type", { count: "exact" })
      .eq("user_id", req.user.id)
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);

    if (type) query = query.eq("type", type);
    if (unread_only === "true") query = query.eq("read", false);

    const { data: notifications, count, error } = await query;
    if (error) {
      console.error("Notifications query error:", error.message);
      return res.status(500).json({ error: "Failed to load notifications" });
    }
    const total = count ?? 0;
    return res.json({
      ok: true,
      notifications: notifications || [],
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  } catch (err) {
    console.error("Notifications error:", err);
    return res.status(500).json({ error: "Failed to load notifications" });
  }
});

// ─── PATCH /api/user/notifications/read-all ───────────────────────────────────
router.patch("/notifications/read-all", async (req, res) => {
  try {
    const { error } = await supabase
      .from("notifications")
      .update({ read: true })
      .eq("user_id", req.user.id)
      .eq("read", false);
    if (error) return res.status(500).json({ error: "Failed to mark all as read" });
    return res.json({ ok: true });
  } catch {
    return res.status(500).json({ error: "Server error" });
  }
});

// ─── PATCH /api/user/notifications/:id/read ───────────────────────────────────
router.patch("/notifications/:id/read", route(async (req, res) => {
  const { id } = validate(idParams, req.params);
  const { data: updated } = checked(
    await supabase
      .from("notifications")
      .update({ read: true })
      .eq("id", id)
      .eq("user_id", req.user.id)
      .select("id")
      .maybeSingle()
  );
  if (!updated) {
    return res.status(404).json({ error: "Notification not found" });
  }
  return res.json({ ok: true });
}));

const panelLimiter=userLimiter(60,60_000);
router.get("/security", panelLimiter, route(async (req, res) => {
  const { data: profile } = checked(
    await supabase
      .from("profiles")
      .select("email_verified, email_verified_at, two_factor_enabled, kyc_status, status, notification_preferences")
      .eq("id", req.user.id)
      .single()
  );
  res.json({
    ok: true,
    security: {
      emailVerified: Boolean(profile.email_verified),
      emailVerifiedAt: profile.email_verified_at ?? null,
      twoFactorEnabled: Boolean(profile.two_factor_enabled),
      kycStatus: profile.kyc_status ?? "not_started",
      status: profile.status ?? "active",
      notificationPreferences: profile.notification_preferences ?? {},
    },
  });
}));

const ledgerQuerySchema = z.object({
  ...pagination,
  type: z.enum(["deposit", "withdrawal_hold", "withdrawal_release", "withdrawal_paid", "reward", "adjustment"]).optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
}).strict();

router.get("/ledger", panelLimiter, route(async (req, res) => {
  const { page, limit, type, from, to } = validate(ledgerQuerySchema, req.query);
  const offset = (page - 1) * limit;

  let query = supabase
    .from("ledger_entries")
    .select("id, type, amount, symbol, ref_type, ref_id, note, created_at", { count: "exact" })
    .eq("user_id", req.user.id)
    .order("created_at", { ascending: false })
    .range(offset, offset + limit - 1);

  if (type) query = query.eq("type", type);
  if (from) query = query.gte("created_at", from);
  if (to) query = query.lte("created_at", to);

  const [{ data: entries, count }, balance] = await Promise.all([
    query.then(checked),
    getUserBalance(supabase, req.user.id),
  ]);

  const total = count ?? 0;
  res.json({
    ok: true,
    balance,
    entries: entries ?? [],
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  });
}));

router.get("/portfolio",panelLimiter,route(async(req,res)=>{
 const {range}=validate(z.object({range:z.enum(["7D","30D","90D"])}).strict(),req.query);
 const since=new Date(Date.now()-Number(range.slice(0,-1))*86400000).toISOString();
 const {data}=checked(await supabase.from("portfolio_snapshots").select("total_value,recorded_at").eq("user_id",req.user.id).gte("recorded_at",since).order("recorded_at",{ascending:true}));
 res.json({ok:true,snapshots:data??[]});
}));
router.patch("/preferences",panelLimiter,route(async(req,res)=>{
 const prefs=validate(z.object({transactions:z.boolean(),referrals:z.boolean(),governance:z.boolean(),news:z.boolean()}).strict(),req.body);
 checked(await supabase.from("profiles").update({notification_preferences:prefs}).eq("id",req.user.id));res.json({ok:true});
}));
const referralListSchema = z.object(pagination).strict();
router.get("/referrals", panelLimiter, route(async (req, res) => {
  const { page, limit } = validate(referralListSchema, req.query);
  const { data: profile } = checked(await supabase.from("profiles").select("referral_code").eq("id", req.user.id).single());
  const referralCode = profile.referral_code;
  const referralLink = `${config.FRONTEND_URL.replace(/\/$/, "")}/register?ref=${encodeURIComponent(referralCode)}`;
  const offset = (page - 1) * limit;

  const [{ data: users, count }, { count: verifiedCount }, { data: rewards }, { data: sponsorRef }] = await Promise.all([
    supabase
      .from("profiles")
      .select("id, display_name, created_at, kyc_status", { count: "exact" })
      .eq("sponsor_id", req.user.id)
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1)
      .then(checked),
    supabase
      .from("profiles")
      .select("id", { count: "exact", head: true })
      .eq("sponsor_id", req.user.id)
      .eq("kyc_status", "approved")
      .then(checked),
    supabase
      .from("rewards")
      .select("amount")
      .eq("user_id", req.user.id)
      .eq("source", "referral")
      .then(checked),
    supabase
      .from("profiles")
      .select("sponsor_id")
      .eq("id", req.user.id)
      .maybeSingle()
      .then(checked),
  ]);

  const totalReferrals = count ?? 0;
  const verified = verifiedCount ?? 0;

  const referralIds = (users ?? []).map((u) => u.id).filter(Boolean);
  const tierByUserId = new Map();
  if (referralIds.length > 0) {
    try {
      const { data: historyRows } = await supabase
        .from("membership_history")
        .select("user_id, tier_name")
        .in("user_id", referralIds)
        .is("effective_to", null);
      for (const row of historyRows ?? []) {
        if (row.user_id && !tierByUserId.has(row.user_id)) {
          tierByUserId.set(row.user_id, row.tier_name);
        }
      }
    } catch {
      // Non-fatal: membership_history may not be mocked in legacy unit tests
    }
  }

  const masked = (users ?? []).map((u) => ({
    id: u.id,
    display_name: maskDisplayName(u.display_name),
    created_at: u.created_at,
    kyc_status: u.kyc_status,
    membership_tier: tierByUserId.get(u.id) ?? null,
  }));

  let sponsor = null;
  if (sponsorRef?.sponsor_id) {
    const { data: sponsorRow } = checked(
      await supabase
        .from("profiles")
        .select("display_name, referral_code")
        .eq("id", sponsorRef.sponsor_id)
        .maybeSingle()
    );
    if (sponsorRow) {
      sponsor = {
        displayName: maskDisplayName(sponsorRow.display_name),
        referralCode: sponsorRow.referral_code,
      };
    }
  }

  res.json({
    ok: true,
    referralCode,
    referralLink,
    sponsor,
    totalReferrals,
    verified,
    pending: Math.max(0, totalReferrals - verified),
    page,
    limit,
    totalPages: Math.ceil(totalReferrals / limit),
    rewardsEarned: sum(rewards ?? [], "amount"),
    referrals: masked,
    recentReferrals: masked,
  });
}));

const SEVEN_LEVEL_CAPS = [
  { level: 1, name: "Level 1", maxMembers: 2 },
  { level: 2, name: "Level 2", maxMembers: 4 },
  { level: 3, name: "Level 3", maxMembers: 8 },
  { level: 4, name: "Level 4", maxMembers: 16 },
  { level: 5, name: "Level 5", maxMembers: 32 },
  { level: 6, name: "Level 6", maxMembers: 64 },
  { level: 7, name: "Level 7", maxMembers: 128 },
];

// ─── GET /api/user/referrals/team-overview ────────────────────────────────────
router.get("/referrals/team-overview", panelLimiter, route(async (req, res) => {
  const [{ data: nodes }, { data: defs }, { data: memberState }] = await Promise.all([
    supabase
      .from("team_hierarchy_nodes")
      .select("level, relationship_type")
      .eq("root_user_id", req.user.id)
      .then((r) => (r.error ? { data: [] } : r)),
    supabase
      .from("seven_level_definitions")
      .select("level, name, max_members, proposed_fee_usd, collected_usd, upgrade_usd, donation_usd, income_usd, coin_reward, coin_lock, cash_income_usd, lock_percent, compensation_enabled, review_status")
      .order("level", { ascending: true })
      .then((r) => (r.error ? { data: null } : r)),
    supabase
      .from("seven_level_members")
      .select("*")
      .eq("user_id", req.user.id)
      .maybeSingle()
      .then((r) => (r.error ? { data: null } : r)),
  ]);

  const countsByLevel = new Map();
  let directCount = 0;
  let indirectCount = 0;
  for (const row of nodes ?? []) {
    countsByLevel.set(row.level, (countsByLevel.get(row.level) ?? 0) + 1);
    if (row.level === 1) directCount += 1;
    else indirectCount += 1;
  }

  const levels = (defs?.length ? defs : SEVEN_LEVEL_CAPS.map((c) => ({
    level: c.level,
    name: c.name,
    max_members: c.maxMembers,
    compensation_enabled: false,
    review_status: "unavailable",
  }))).map((d) => ({
    level: d.level,
    name: d.name,
    maxMembers: d.max_members,
    currentMembers: countsByLevel.get(d.level) ?? 0,
    feeEachUsd: Number(d.proposed_fee_usd ?? 0),
    collectedUsd: Number(d.collected_usd ?? 0),
    upgradeUsd: Number(d.upgrade_usd ?? 0),
    donationUsd: Number(d.donation_usd ?? 0),
    incomeUsd: Number(d.income_usd ?? 0),
    coinReward: Number(d.coin_reward ?? 0),
    coinLock: Number(d.coin_lock ?? 0),
    cashIncomeUsd: Number(d.cash_income_usd ?? 0),
    lockPercent: Number(d.lock_percent ?? 0),
    compensationEnabled: d.compensation_enabled === true,
    reviewStatus: d.review_status ?? "unavailable",
  }));
  const compensation = summarizeCompensation(defs?.length ? defs : []);

  return res.json({
    ok: true,
    maxTotalMembers: 254,
    totalMembers: directCount + indirectCount,
    directCount,
    indirectCount,
    financialEntitlementsEnabled: compensation.anyEnabled,
    member: memberState ?? null,
    levels,
  });
}));

const teamTreeQuerySchema = z.object({
  ...pagination,
  level: z.coerce.number().int().min(1).max(7).optional(),
  relationship: z.enum(["direct", "indirect"]).optional(),
}).strict();

// ─── GET /api/user/referrals/team-tree ────────────────────────────────────────
router.get("/referrals/team-tree", panelLimiter, route(async (req, res) => {
  const { page, limit, level, relationship } = validate(teamTreeQuerySchema, req.query);
  const offset = (page - 1) * limit;

  let query = supabase
    .from("team_hierarchy_nodes")
    .select("id, member_user_id, parent_user_id, level, position_index, relationship_type, created_at", { count: "exact" })
    .eq("root_user_id", req.user.id)
    .order("level", { ascending: true })
    .order("created_at", { ascending: false })
    .range(offset, offset + limit - 1);

  if (level) query = query.eq("level", level);
  if (relationship) query = query.eq("relationship_type", relationship);

  const { data: nodes, count, error: nodesErr } = await query;
  if (nodesErr) {
    if (nodesErr.code === "42P01" || nodesErr.code === "PGRST205" || /does not exist|schema cache/i.test(nodesErr.message ?? "")) {
      return res.json({
        ok: true,
        members: [],
        financialEntitlementsEnabled: false,
        pagination: { page, limit, total: 0, totalPages: 0 },
      });
    }
    checked({ error: nodesErr });
  }
  const memberIds = (nodes ?? []).map((n) => n.member_user_id).filter(Boolean);

  const profileMap = new Map();
  if (memberIds.length > 0) {
    const { data: memberProfiles } = checked(
      await supabase
        .from("profiles")
        .select("id, display_name, unique_user_id, kyc_status")
        .in("id", memberIds)
    );
    for (const p of memberProfiles ?? []) {
      profileMap.set(p.id, p);
    }
  }

  const members = (nodes ?? []).map((n) => {
    const prof = profileMap.get(n.member_user_id);
    return {
      id: n.id,
      memberUserId: n.member_user_id,
      parentUserId: n.parent_user_id,
      level: n.level,
      positionIndex: n.position_index,
      relationshipType: n.relationship_type,
      displayName: maskDisplayName(prof?.display_name),
      uniqueUserId: prof?.unique_user_id ?? null,
      kycStatus: prof?.kyc_status ?? "not_started",
      joinedAt: n.created_at,
    };
  });

  const total = count ?? 0;
  return res.json({
    ok: true,
    members,
    financialEntitlementsEnabled: (await loadCompensationState(supabase)).anyEnabled,
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  });
}));

const bindReferralSchema = z.object({
  referralCode: z.string().trim().regex(/^[A-Za-z0-9-]{4,16}$/, "Invalid referral code"),
}).strict();

// ─── 7-level income ledger (member view, read-only) ───────────────────────────
// Record-only: shows calculated income and its review status. Nothing here pays out.
const INCOME_STATUSES = ["pending", "approved", "rejected", "blocked"];
const incomeListSchema = z.object({
  ...pagination,
  status: z.enum(INCOME_STATUSES).optional(),
  level: z.coerce.number().int().min(1).max(7).optional(),
}).strict();

router.get("/seven-level/income-summary", panelLimiter, route(async (req, res) => {
  validate(z.object({}).strict(), req.query);
  const { data } = checked(await supabase.rpc("seven_level_income_summary", { p_member: req.user.id }));
  const byStatus = Object.fromEntries(INCOME_STATUSES.map((s) => [s, { count: 0, totalUsd: "0.0000" }]));
  let total = 0n;
  for (const row of data ?? []) {
    byStatus[row.status] = { count: Number(row.entry_count), totalUsd: decimal(units(row.total_usd), 4) };
    total += units(row.total_usd);
  }
  res.json({
    ok: true,
    byStatus,
    totalRecordedUsd: decimal(total, 4),
    payoutReleaseEnabled: false,
    note: "Income is recorded for review only. Approval and payouts are disabled.",
  });
}));

router.get("/seven-level/income-ledger", panelLimiter, route(async (req, res) => {
  const { page, limit, status, level } = validate(incomeListSchema, req.query);
  const offset = (page - 1) * limit;
  let query = supabase
    .from("seven_level_income_ledger")
    .select("id, level, amount_usd, status, status_reason, created_at, reviewed_at", { count: "exact" })
    .eq("member_user_id", req.user.id)
    .order("created_at", { ascending: false })
    .range(offset, offset + limit - 1);
  if (status) query = query.eq("status", status);
  if (level) query = query.eq("level", level);
  const { data, count } = checked(await query);
  const total = count ?? 0;
  res.json({
    ok: true,
    entries: data ?? [],
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  });
}));

router.post("/referrals/bind", panelLimiter, route(async (req, res) => {
  const { referralCode } = validate(bindReferralSchema, req.body);
  const cleanCode = referralCode.toUpperCase();

  const { data: currentProfile } = checked(
    await supabase.from("profiles").select("id, sponsor_id").eq("id", req.user.id).single()
  );
  if (currentProfile.sponsor_id) {
    return res.status(409).json({ error: "Sponsor is already attributed to this account" });
  }

  const { data: sponsor } = checked(
    await supabase
      .from("profiles")
      .select("id, referral_code, sponsor_id")
      .ilike("referral_code", cleanCode)
      .maybeSingle()
  );
  if (!sponsor) {
    return res.status(400).json({ error: "Invalid referral code", fields: { referralCode: "Invalid referral code" } });
  }
  if (sponsor.id === req.user.id) {
    return res.status(400).json({ error: "You cannot use your own referral code", fields: { referralCode: "Self-referral is not allowed" } });
  }

  // Prevent circular referral chains (walk up sponsor_id up to 20 hops).
  let cursor = sponsor.sponsor_id;
  for (let hop = 0; hop < 20 && cursor; hop++) {
    if (cursor === req.user.id) {
      return res.status(400).json({ error: "Circular referral relationship is not allowed" });
    }
    const { data: nextSponsor } = checked(
      await supabase.from("profiles").select("sponsor_id").eq("id", cursor).maybeSingle()
    );
    cursor = nextSponsor?.sponsor_id ?? null;
  }

  checked(
    await supabase
      .from("profiles")
      .update({ sponsor_id: sponsor.id, referred_by: sponsor.referral_code, updated_at: new Date().toISOString() })
      .eq("id", req.user.id)
      .is("sponsor_id", null)
  );

  return res.json({
    ok: true,
    sponsor: { referralCode: sponsor.referral_code },
  });
}));
export default router;
