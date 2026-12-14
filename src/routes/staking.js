import { Router } from "express";
import { z } from "zod";
import { formatUnits } from "viem";
import { supabase } from "../supabase.js";
import { config } from "../config.js";
import { decimal, units } from "../lib/amounts.js";
import { isBlockchainConfigured, isTxHashAlreadyUsed, verifyVaultTransaction } from "../lib/blockchain.js";
import { checked, validate, empty, pagination, userLimiter, getUserBalance } from "../lib/user-panel.js";

const router = Router();
router.use(userLimiter(30, 60_000));

const VALID_LOCK_DAYS = [30, 90, 180, 365];
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

const recordStakeSchema = z.object({
  amount: z
    .string()
    .regex(/^\d{1,18}(\.\d{1,18})?$/, "Invalid amount format")
    .refine((v) => units(v) > 0n, "Amount must be greater than 0")
    .optional(),
  walletAddress: z
    .string()
    .regex(/^0x[0-9a-fA-F]{40}$/, "Invalid wallet address"),
  lockDays: z.number().refine((v) => VALID_LOCK_DAYS.includes(v), `Lock days must be one of ${VALID_LOCK_DAYS.join(", ")}`),
  stakeTransactionHash: z.string().regex(TX_HASH_RE, "Invalid transaction hash"),
  rewardRate: z.number().min(0).max(100).optional(),
  symbol: z.string().min(1).max(20).default("TOKEN"),
});

const recordUnstakeSchema = z.object({
  positionId: z.string().uuid("Invalid position ID"),
  unstakeTransactionHash: z.string().regex(TX_HASH_RE, "Invalid transaction hash"),
});

// ─── GET /api/user/staking ──────────────────────────────────────────────────────
router.get("/", async (req, res, next) => {
  const userId = req.user.id;
  try {
    validate(empty, req.query);
    const [positionsResult, configResult, summaryResult, balance] = await Promise.all([
      supabase
        .from("staking_positions")
        .select("*")
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .limit(50),
      supabase.from("staking_config").select("*").eq("is_active", true).order("lock_days"),
      supabase.rpc("get_staking_summary", { p_user_id: userId }),
      getUserBalance(supabase, userId),
    ]);

    [positionsResult, configResult, summaryResult].forEach(checked);
    const positions = positionsResult.data ?? [];
    const rawSummary = summaryResult.data;
    const s = rawSummary && typeof rawSummary === "object" ? rawSummary : {};

    const totalPoolStaked = decimal(units(s.total_pool_staked ?? "0"), 4);
    const totalStaked = decimal(units(s.user_total_staked ?? "0"), 4);
    const totalEarned = decimal(units(s.user_total_earned ?? "0"), 4);
    const pendingRewards = decimal(units(s.user_pending_rewards ?? "0"), 4);
    const contractConfigured = isBlockchainConfigured();

    return res.json({
      ok: true,
      positions,
      availableBalance: balance.available,
      heldBalance: balance.held,
      rewardsPoolBalance: pendingRewards,
      lockOptions: configResult.data ?? [],
      totalPoolStaked,
      contractConfigured,
      chainId: config.CHAIN_ID,
      tokenContractAddress: config.TOKEN_CONTRACT_ADDRESS || null,
      lockContractAddress: config.LOCK_CONTRACT_ADDRESS || null,
      confirmationsRequired: config.CONFIRMATIONS_REQUIRED,
      summary: {
        totalStaked,
        activePositions: Number(s.user_active_positions ?? 0),
        totalEarned,
        pendingRewards,
      },
    });
  } catch (err) {
    next(err);
  }
});

// ─── GET /api/user/staking/maturity ────────────────────────────────────────────
router.get("/maturity", async (req, res, next) => {
  const userId = req.user.id;
  try {
    validate(empty, req.query);
    const { data: rows } = checked(
      await supabase
        .from("staking_positions")
        .select("id, amount, symbol, lock_days, started_at, unlocks_at, status, on_chain_position_id, stake_tx_hash, unstake_tx_hash")
        .eq("user_id", userId)
        .in("status", ["active", "unlocked"])
        .order("unlocks_at", { ascending: true })
        .limit(100)
    );
    const nowMs = Date.now();
    const positions = (rows ?? []).map((p) => {
      const unlocksMs = new Date(p.unlocks_at).getTime();
      const remainingSeconds = Number.isFinite(unlocksMs) ? Math.max(0, Math.floor((unlocksMs - nowMs) / 1000)) : 0;
      return {
        ...p,
        isMatured: remainingSeconds === 0 || p.status === "unlocked",
        remainingSeconds,
      };
    });
    return res.json({ ok: true, contractConfigured: isBlockchainConfigured(), positions });
  } catch (err) {
    next(err);
  }
});

// ─── GET /api/user/staking/positions ───────────────────────────────────────────
router.get("/positions", async (req, res) => {
  const userId = req.user.id;
  const parsedQuery = z
    .object({
      status: z.enum(["active", "unlocked", "claimed", "cancelled"]).optional(),
      page: pagination.page,
      limit: pagination.limit,
    })
    .strict()
    .safeParse(req.query);
  if (!parsedQuery.success) return res.status(400).json({ error: "Invalid query parameters" });
  const { status, page, limit } = parsedQuery.data;
  const offset = (page - 1) * limit;

  try {
    let query = supabase
      .from("staking_positions")
      .select("*", { count: "exact" })
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);

    if (status) {
      query = query.eq("status", status);
    }

    const { data: positions, count, error } = await query;
    if (error) {
      return res.status(500).json({ error: "Failed to fetch positions" });
    }

    const total = count ?? 0;
    return res.json({
      ok: true,
      positions: positions ?? [],
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  } catch (err) {
    console.error("Positions GET error:", err);
    return res.status(500).json({ error: "Failed to fetch positions" });
  }
});

// ─── POST /api/user/staking/record ─────────────────────────────────────────────
router.post("/record", async (req, res, next) => {
  const parsed = recordStakeSchema.safeParse(req.body);
  if (!parsed.success) {
    const fields = {};
    for (const issue of parsed.error.issues) {
      const k = issue.path[0];
      if (k && !fields[k]) fields[k] = issue.message;
    }
    return res.status(400).json({ error: "Invalid staking data", fields });
  }

  if (!isBlockchainConfigured()) {
    return res.status(503).json({ error: "Staking contract receipt verification is not configured" });
  }

  const { walletAddress, stakeTransactionHash, symbol } = parsed.data;
  const normalizedWallet = walletAddress.toLowerCase();
  const normalizedTx = stakeTransactionHash.toLowerCase();

  try {
    const [{ data: walletRow }, { data: existingTx }] = await Promise.all([
      supabase
        .from("wallets")
        .select("id, address")
        .eq("user_id", req.user.id)
        .ilike("address", normalizedWallet)
        .maybeSingle()
        .then(checked),
      supabase
        .from("staking_positions")
        .select("id")
        .ilike("stake_tx_hash", normalizedTx)
        .maybeSingle()
        .then(checked),
    ]);

    if (!walletRow) {
      return res.status(403).json({ error: "Wallet address is not linked to your account" });
    }
    if (existingTx || (await isTxHashAlreadyUsed(supabase, stakeTransactionHash))) {
      return res.status(409).json({ error: "Transaction hash has already been recorded" });
    }

    const { args, confirmations } = await verifyVaultTransaction({
      txHash: stakeTransactionHash,
      expectedEventName: "TokensLocked",
      expectedSender: walletAddress,
    });

    const onChainAmount = formatUnits(args.amount, 18);
    if (units(onChainAmount) <= 0n) {
      return res.status(400).json({ error: "On-chain lock amount must be greater than 0" });
    }

    const onChainLockDays = Number(args.lockDays);
    if (!VALID_LOCK_DAYS.includes(onChainLockDays)) {
      return res.status(400).json({ error: "Unsupported on-chain lock duration" });
    }

    const { data: cfg } = checked(
      await supabase
        .from("staking_config")
        .select("reward_rate_bps")
        .eq("lock_days", onChainLockDays)
        .eq("is_active", true)
        .maybeSingle()
    );

    const startedAt = new Date(Number(args.lockedAt) * 1000).toISOString();
    const unlocksAt = new Date(Number(args.unlockTime) * 1000).toISOString();
    const onChainPositionId = Number(args.positionId);

    const { data: position, error: insertErr } = await supabase
      .from("staking_positions")
      .insert({
        user_id: req.user.id,
        wallet_address: normalizedWallet,
        amount: onChainAmount,
        symbol,
        started_at: startedAt,
        lock_days: onChainLockDays,
        unlocks_at: unlocksAt,
        earned: "0",
        reward_rate: cfg ? Number(cfg.reward_rate_bps) / 100 : 0,
        status: "active",
        stake_tx_hash: normalizedTx,
        chain_id: config.CHAIN_ID,
        on_chain_position_id: onChainPositionId,
      })
      .select("*")
      .single();

    if (insertErr) {
      if (insertErr.code === "23505") {
        return res.status(409).json({ error: "Transaction or position has already been recorded" });
      }
      console.error("Staking record insert error:", insertErr.message);
      return res.status(500).json({ error: "Failed to record staking position" });
    }

    await supabase.from("notifications").insert({
      user_id: req.user.id,
      title: "Tokens locked on-chain",
      message: `Locked ${onChainAmount} ${symbol} for ${onChainLockDays} days (Position #${onChainPositionId}).`,
      type: "transaction",
      link: "/staking",
      link_type: "internal",
    });

    return res.status(201).json({
      ok: true,
      confirmations,
      position,
    });
  } catch (err) {
    next(err);
  }
});

// ─── POST /api/user/staking/record-unstake ──────────────────────────────────────
router.post("/record-unstake", async (req, res, next) => {
  const parsed = recordUnstakeSchema.safeParse(req.body);
  if (!parsed.success) {
    const fields = {};
    for (const issue of parsed.error.issues) {
      const k = issue.path[0];
      if (k && !fields[k]) fields[k] = issue.message;
    }
    return res.status(400).json({ error: "Invalid unstake data", fields });
  }

  if (!isBlockchainConfigured()) {
    return res.status(503).json({ error: "Staking contract receipt verification is not configured" });
  }

  const { positionId, unstakeTransactionHash } = parsed.data;
  const normalizedTx = unstakeTransactionHash.toLowerCase();

  try {
    const [{ data: position }, { data: existingUnstake }] = await Promise.all([
      supabase
        .from("staking_positions")
        .select("*")
        .eq("id", positionId)
        .eq("user_id", req.user.id)
        .maybeSingle()
        .then(checked),
      supabase
        .from("staking_positions")
        .select("id")
        .ilike("unstake_tx_hash", normalizedTx)
        .maybeSingle()
        .then(checked),
    ]);

    if (!position) {
      return res.status(404).json({ error: "Staking position not found" });
    }
    if (position.status === "claimed" || position.status === "cancelled") {
      return res.status(409).json({ error: "Staking position has already been unlocked" });
    }
    if (existingUnstake) {
      return res.status(409).json({ error: "Unstake transaction hash has already been recorded" });
    }

    const { args, confirmations } = await verifyVaultTransaction({
      txHash: unstakeTransactionHash,
      expectedEventName: "TokensUnlocked",
      expectedSender: position.wallet_address,
    });

    if (
      position.on_chain_position_id !== null &&
      position.on_chain_position_id !== undefined &&
      Number(args.positionId) !== Number(position.on_chain_position_id)
    ) {
      return res.status(400).json({ error: "Unlocked on-chain position ID does not match record" });
    }

    const onChainAmount = formatUnits(args.amount, 18);
    if (units(onChainAmount) !== units(position.amount)) {
      return res.status(400).json({ error: "Unlocked on-chain amount does not match position amount" });
    }

    const { data: updated, error: updateErr } = await supabase
      .from("staking_positions")
      .update({
        status: "claimed",
        unstake_tx_hash: normalizedTx,
        updated_at: new Date().toISOString(),
      })
      .eq("id", position.id)
      .eq("user_id", req.user.id)
      .select("*")
      .single();

    if (updateErr) {
      if (updateErr.code === "23505") {
        return res.status(409).json({ error: "Unstake transaction hash has already been recorded" });
      }
      console.error("Unstake update error:", updateErr.message);
      return res.status(500).json({ error: "Failed to record unstake" });
    }

    await supabase.from("notifications").insert({
      user_id: req.user.id,
      title: "Tokens unlocked",
      message: `Principal of ${position.amount} ${position.symbol} unlocked to your wallet.`,
      type: "transaction",
      link: "/staking",
      link_type: "internal",
    });

    return res.json({
      ok: true,
      confirmations,
      position: updated,
    });
  } catch (err) {
    next(err);
  }
});

export default router;
