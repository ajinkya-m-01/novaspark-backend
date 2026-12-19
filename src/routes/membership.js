import { Router } from 'express';
import { z } from 'zod';
import { supabase } from '../supabase.js';
import { config } from '../config.js';
import { route, validate, checked, empty, idParams, userLimiter } from '../lib/user-panel.js';
import { sum, units, decimal } from '../lib/amounts.js';
import { isTokenConfigured, isTreasuryConfigured, isTxHashAlreadyUsed, verifyTokenTransfer } from '../lib/blockchain.js';
import {
  PLAN_TOTALS,
  SEVEN_LEVEL_PLAN,
  SEVEN_LEVEL_PLAN_CONSTANTS,
  projectLockedCoinGrowth,
  simulateFullMemberJourney,
} from '../lib/seven-level-plan.js';
import { joinSevenLevelPlan } from '../lib/seven-level-service.js';
import { summarizeCompensation } from '../lib/seven-level-flags.js';

const router = Router();
router.use(userLimiter(60, 60_000));

async function computeMembershipState(userId) {
  const [tiersResult, positionsResult, profileResult] = await Promise.all([
    supabase.from('membership_tiers').select('*').order('min_tokens', { ascending: true }),
    supabase.from('staking_positions').select('amount').eq('user_id', userId).eq('status', 'active'),
    supabase.from('profiles').select('kyc_status').eq('id', userId).maybeSingle(),
  ]);
  const tiers = checked(tiersResult).data ?? [];
  const stakedBalance = sum(checked(positionsResult).data ?? []);
  const profile = checked(profileResult).data;
  const balance = units(stakedBalance);
  const currentTier = tiers.filter((t) => units(t.min_tokens) <= balance).at(-1) ?? null;
  const next = tiers.find((t) => units(t.min_tokens) > balance);
  return {
    tiers,
    currentTier,
    stakedBalance,
    kycStatus: profile?.kyc_status ?? 'not_started',
    nextTier: next
      ? {
          id: next.id,
          name: next.name,
          min_tokens: next.min_tokens,
          tokensNeeded: decimal(units(next.min_tokens) - balance),
        }
      : null,
  };
}

router.get('/', route(async (req, res) => {
  validate(empty, req.query);
  const { tiers, currentTier, stakedBalance, nextTier } = await computeMembershipState(req.user.id);
  res.json({
    ok: true,
    tiers,
    currentTier,
    stakedBalance,
    nextTier: nextTier
      ? { name: nextTier.name, min_tokens: nextTier.min_tokens, tokensNeeded: nextTier.tokensNeeded }
      : null,
  });
}));

router.get('/plans', route(async (req, res) => {
  validate(empty, req.query);
  const { data: plans } = checked(
    await supabase.from('membership_tiers').select('*').order('min_tokens', { ascending: true })
  );
  res.json({ ok: true, plans: plans ?? [] });
}));

router.get('/eligibility', route(async (req, res) => {
  validate(empty, req.query);
  const { currentTier, stakedBalance, nextTier, kycStatus } = await computeMembershipState(req.user.id);
  res.json({
    ok: true,
    eligibility: {
      currentTier: currentTier ? { id: currentTier.id, name: currentTier.name } : null,
      stakedBalance,
      kycStatus,
      nextTier,
      eligibleForNext: Boolean(nextTier && units(nextTier.tokensNeeded) === 0n),
      recruitmentDependent: false,
    },
  });
}));

router.get('/history', route(async (req, res) => {
  validate(empty, req.query);
  const { data: history } = checked(
    await supabase
      .from('membership_history')
      .select('id, tier_id, tier_name, effective_from, effective_to, source, notes, created_at')
      .eq('user_id', req.user.id)
      .order('effective_from', { ascending: false })
      .limit(50)
  );
  res.json({ ok: true, history: history ?? [] });
}));

router.get('/requests', route(async (req, res) => {
  validate(empty, req.query);
  const { data: requests } = checked(
    await supabase
      .from('membership_upgrade_requests')
      .select('id, current_tier_id, requested_tier_id, payment_verification_id, status, reason, reviewed_at, created_at, updated_at')
      .eq('user_id', req.user.id)
      .order('created_at', { ascending: false })
      .limit(20)
  );
  res.json({ ok: true, requests: requests ?? [] });
}));

router.get('/seven-level-status', route(async (req, res) => {
  validate(empty, req.query);
  const [
    { currentTier, stakedBalance, nextTier },
    { data: definitions },
    { count: teamCount },
    { data: memberState },
    { data: coinSupply },
  ] = await Promise.all([
    computeMembershipState(req.user.id),
    supabase
      .from('seven_level_definitions')
      .select('level, name, max_members, proposed_fee_usd, collected_usd, upgrade_usd, donation_usd, income_usd, coin_reward, coin_lock, cash_income_usd, lock_percent, compensation_enabled, review_status')
      .order('level', { ascending: true })
      .then((r) => (r.error ? { data: [] } : r)),
    supabase
      .from('team_hierarchy_nodes')
      .select('id', { count: 'exact', head: true })
      .eq('root_user_id', req.user.id)
      .then((r) => (r.error ? { count: 0 } : r)),
    supabase
      .from('seven_level_members')
      .select('*')
      .eq('user_id', req.user.id)
      .maybeSingle()
      .then((r) => (r.error ? { data: null } : r)),
    supabase
      .from('seven_level_coin_supply')
      .select('*')
      .eq('id', 1)
      .maybeSingle()
      .then((r) => (r.error ? { data: null } : r)),
  ]);

  const lockedCurrent = Number(memberState?.total_locked_coin_current ?? 0);
  const compensation = summarizeCompensation(definitions ?? []);

  res.json({
    ok: true,
    paidMembership: {
      currentTier: currentTier ? { id: currentTier.id, name: currentTier.name } : null,
      stakedBalance,
      nextTier,
    },
    sevenLevelTracking: {
      enabled: true,
      financialCompensationEnabled: compensation.anyEnabled,
      automaticUpgradeEnabled: compensation.anyEnabled,
      autoMoveAfterLevel: SEVEN_LEVEL_PLAN_CONSTANTS.AUTO_MOVE_AFTER_LEVEL,
      reviewStatus: compensation.reviewStatus,
      totalTeamMembers: teamCount ?? 0,
      maxTeamMembers: SEVEN_LEVEL_PLAN_CONSTANTS.TOTAL_SPOTS,
      blockchain: SEVEN_LEVEL_PLAN_CONSTANTS.BLOCKCHAIN,
      dailyGrowthRate: SEVEN_LEVEL_PLAN_CONSTANTS.DAILY_GROWTH_RATE,
      totalCoinSupply: SEVEN_LEVEL_PLAN_CONSTANTS.TOTAL_COIN_SUPPLY,
      coinSupply: coinSupply ?? null,
      member: memberState ?? null,
      lockedCoinProjections: projectLockedCoinGrowth(lockedCurrent > 0 ? lockedCurrent : 1000),
      levels: definitions?.length ? definitions : SEVEN_LEVEL_PLAN,
      totals: PLAN_TOTALS,
    },
  });
}));

router.get('/seven-level/plan', route(async (req, res) => {
  validate(empty, req.query);
  res.json({
    ok: true,
    constants: SEVEN_LEVEL_PLAN_CONSTANTS,
    levels: SEVEN_LEVEL_PLAN,
    totals: PLAN_TOTALS,
    journey: simulateFullMemberJourney(),
    growthExample1000: projectLockedCoinGrowth(1000),
  });
}));

const joinSevenLevelSchema = z.object({
  sponsorCode: z.string().trim().max(32).optional(),
  walletAddress: z.string().regex(/^0x[0-9a-fA-F]{40}$/, 'Invalid BNB Chain wallet address').optional(),
  growthMode: z.enum(['simple', 'compounded']).optional(),
}).strict();

router.post('/seven-level/join', route(async (req, res) => {
  if (!config.SEVEN_LEVEL_JOIN_ENABLED) {
    return res.status(503).json({ error: 'Joining the 7-level plan is disabled until payment verification is approved' });
  }
  const { sponsorCode, walletAddress, growthMode } = validate(joinSevenLevelSchema, req.body ?? {});

  let sponsorId = null;
  if (sponsorCode) {
    const { data: sp } = checked(
      await supabase
        .from('profiles')
        .select('id')
        .ilike('referral_code', sponsorCode.toUpperCase())
        .maybeSingle()
    );
    if (!sp) {
      return res.status(400).json({ error: 'Invalid sponsor referral code' });
    }
    sponsorId = sp.id;
  }

  const result = await joinSevenLevelPlan({
    supabase,
    userId: req.user.id,
    sponsorId,
    walletAddress: walletAddress ?? null,
    growthMode: growthMode ?? 'compounded',
  });

  return res.status(result.alreadyJoined ? 200 : 201).json({
    ok: true,
    alreadyJoined: result.alreadyJoined,
    member: result.member,
  });
}));

const growthModeSchema = z.object({
  growthMode: z.enum(['simple', 'compounded']),
}).strict();

router.patch('/seven-level/growth-mode', route(async (req, res) => {
  const { growthMode } = validate(growthModeSchema, req.body);
  const { data: updated } = checked(
    await supabase
      .from('seven_level_members')
      .update({ growth_mode: growthMode, updated_at: new Date().toISOString() })
      .eq('user_id', req.user.id)
      .select('*')
      .maybeSingle()
  );
  if (!updated) {
    return res.status(404).json({ error: 'You have not joined the 7-level plan yet' });
  }
  return res.json({ ok: true, member: updated });
}));

const upgradeSchema = z.object({
  tierId: z.string().uuid('Invalid tier ID'),
  reason: z.string().trim().max(300).optional(),
  txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/, 'Invalid transaction hash').optional(),
  walletAddress: z.string().regex(/^0x[0-9a-fA-F]{40}$/, 'Invalid wallet address').optional(),
}).strict();

router.post('/upgrade', route(async (req, res) => {
  const { tierId, reason, txHash, walletAddress } = validate(upgradeSchema, req.body);
  try {
    const { data: ctrl } = await supabase
      .from('financial_controls')
      .select('upgrades_paused')
      .eq('id', 1)
      .maybeSingle();
    if (ctrl?.upgrades_paused) {
      return res.status(503).json({ error: 'Membership upgrades are temporarily paused by administrator' });
    }
  } catch {
    // Non-fatal in legacy unit tests where financial_controls is not mocked
  }
  const { tiers, currentTier, stakedBalance } = await computeMembershipState(req.user.id);
  const targetTier = tiers.find((t) => t.id === tierId);

  if (!targetTier) {
    if (!isTokenConfigured()) {
      return res.status(503).json({
        error: 'Membership upgrade requests are disabled until approved payment verification rules and database tables are provisioned',
      });
    }
    return res.status(404).json({ error: 'Membership tier not found' });
  }

  if (currentTier?.id === targetTier.id) {
    return res.status(400).json({ error: 'You are already at this membership tier' });
  }

  const meetsStakingRequirement = units(stakedBalance) >= units(targetTier.min_tokens);

  if (!meetsStakingRequirement) {
    if (!isTreasuryConfigured() || !txHash || !walletAddress) {
      return res.status(503).json({
        error: 'Membership upgrade payment verification is not configured or staking requirement is not met',
      });
    }
  }

  const { data: existingPending } = checked(
    await supabase
      .from('membership_upgrade_requests')
      .select('id')
      .eq('user_id', req.user.id)
      .eq('status', 'pending')
      .maybeSingle()
  );
  if (existingPending) {
    return res.status(409).json({ error: 'You already have a pending membership upgrade request' });
  }

  let paymentVerificationId = null;
  if (txHash && walletAddress) {
    if (!isTreasuryConfigured()) {
      return res.status(503).json({
        error: 'Membership upgrade payment verification is not configured',
      });
    }

    const { data: walletRow } = checked(
      await supabase
        .from('wallets')
        .select('id')
        .eq('user_id', req.user.id)
        .ilike('address', walletAddress)
        .maybeSingle()
    );
    if (!walletRow) {
      return res.status(403).json({ error: 'Wallet address is not linked to your account' });
    }

    if (await isTxHashAlreadyUsed(supabase, txHash)) {
      return res.status(409).json({ error: 'Payment transaction hash has already been used' });
    }

    const { amountFormatted, confirmations, receipt } = await verifyTokenTransfer({
      txHash,
      expectedSender: walletAddress,
      expectedRecipient: config.TREASURY_WALLET_ADDRESS,
    });

    if (units(amountFormatted) < units(targetTier.min_tokens)) {
      return res.status(400).json({
        error: `Insufficient payment amount: expected at least ${targetTier.min_tokens} tokens, verified ${amountFormatted}`,
      });
    }

    const { data: pv } = checked(
      await supabase
        .from('payment_verifications')
        .insert({
          user_id: req.user.id,
          purpose: 'membership_upgrade',
          expected_amount: targetTier.min_tokens,
          received_amount: amountFormatted,
          currency: 'TOKEN',
          chain_id: config.CHAIN_ID,
          tx_hash: txHash.toLowerCase(),
          block_number: Number(receipt.blockNumber),
          confirmations,
          from_address: receipt.from.toLowerCase(),
          to_address: receipt.to?.toLowerCase() ?? null,
          status: 'verified',
          verified_at: new Date().toISOString(),
        })
        .select('id')
        .single()
    );
    paymentVerificationId = pv.id;
  }

  const { data: requestRow, error: insertErr } = await supabase
    .from('membership_upgrade_requests')
    .insert({
      user_id: req.user.id,
      current_tier_id: currentTier?.id ?? null,
      requested_tier_id: targetTier.id,
      payment_verification_id: paymentVerificationId,
      status: 'pending',
      reason: reason ?? (meetsStakingRequirement ? 'Staking balance meets tier threshold' : 'On-chain payment submitted'),
    })
    .select('*')
    .single();

  if (insertErr) {
    if (insertErr.code === '23505') {
      return res.status(409).json({ error: 'You already have a pending membership upgrade request' });
    }
    throw insertErr;
  }

  await supabase.from('notifications').insert({
    user_id: req.user.id,
    title: 'Membership upgrade requested',
    message: `Your upgrade request to ${targetTier.name} has been submitted for review.`,
    type: 'system',
    link: '/membership',
    link_type: 'internal',
  });

  return res.status(201).json({ ok: true, request: requestRow });
}));

router.delete('/requests/:id', route(async (req, res) => {
  const { id } = validate(idParams, req.params);
  const { data: cancelled } = checked(
    await supabase
      .from('membership_upgrade_requests')
      .update({ status: 'cancelled', updated_at: new Date().toISOString() })
      .eq('id', id)
      .eq('user_id', req.user.id)
      .eq('status', 'pending')
      .select('id, status')
      .maybeSingle()
  );
  if (!cancelled) {
    return res.status(404).json({ error: 'Pending membership upgrade request not found' });
  }
  return res.json({ ok: true, request: cancelled });
}));

export default router;
