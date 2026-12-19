import {
  SEVEN_LEVEL_PLAN,
  SEVEN_LEVEL_PLAN_CONSTANTS,
  computeLockedCoinGrowth,
  getLevelSpec,
  splitLevelPayment,
} from "./seven-level-plan.js";

/**
 * Finds the first available parent slot in a 2-wide BFS tree rooted at `rootUserId`.
 * Returns `rootUserId` if Level 1 has fewer than 2 direct children; otherwise BFS over levels 1..6.
 */
async function findFirstAvailableTwoWideParent(supabase, rootUserId) {
  const { data: nodes } = await supabase
    .from("team_hierarchy_nodes")
    .select("member_user_id, parent_user_id, level, position_index")
    .eq("root_user_id", rootUserId)
    .order("level", { ascending: true })
    .order("position_index", { ascending: true });

  const allNodes = nodes ?? [];
  const childrenCount = new Map();
  childrenCount.set(rootUserId, 0);

  for (const n of allNodes) {
    const p = n.parent_user_id ?? rootUserId;
    childrenCount.set(p, (childrenCount.get(p) ?? 0) + 1);
    if (!childrenCount.has(n.member_user_id)) {
      childrenCount.set(n.member_user_id, 0);
    }
  }

  if ((childrenCount.get(rootUserId) ?? 0) < 2) {
    return rootUserId;
  }

  for (const n of allNodes) {
    if (n.level < SEVEN_LEVEL_PLAN_CONSTANTS.MAX_LEVELS && (childrenCount.get(n.member_user_id) ?? 0) < 2) {
      return n.member_user_id;
    }
  }

  return null;
}

/**
 * Records one calculated income in the income ledger (record-only: no wallet credit, no payout).
 * Idempotent in the database, so calling it again for the same payment is harmless. A failure here
 * is logged and never changes the existing distribution result; the admin backfill heals gaps.
 */
export async function recordIncomeLedger(supabase, distributionId) {
  if (!distributionId) return null;
  try {
    const { data, error } = await supabase.rpc("record_seven_level_income", {
      p_distribution_id: distributionId,
    });
    if (error) {
      console.error("seven-level income ledger error:", error.message);
      return null;
    }
    return data ?? null;
  } catch (err) {
    console.error("seven-level income ledger error:", err?.message ?? err);
    return null;
  }
}

const PLAN_LEVELS = [1, 2, 3, 4, 5, 6, 7];

/**
 * The per-person split for one level. Unchanged calculation: the database level definition
 * (total / max_members) when present, otherwise the constants in seven-level-plan.js.
 */
export function splitFromDefinition(level, dbDef) {
  let split = splitLevelPayment(level);
  if (dbDef && Number(dbDef.max_members) > 0 && dbDef.income_usd !== undefined) {
    const people = Number(dbDef.max_members);
    const feePaid = Number(dbDef.proposed_fee_usd ?? split.feePaid);
    const upgrade = Number(dbDef.upgrade_usd ?? 0) / people;
    const donation = Number(dbDef.donation_usd ?? 0) / people;
    const income = Number(dbDef.income_usd ?? 0) / people;
    const coin = Number(dbDef.coin_reward ?? 0) / people;
    const coinLock = Number(dbDef.coin_lock ?? 0) / people;
    const cashIncome = dbDef.cash_income_usd !== undefined
      ? Number(dbDef.cash_income_usd) / people
      : Math.max(0, income - coinLock);
    split = { level, feePaid, upgrade, donation, income, coin, coinLock, cashIncome };
  }
  return split;
}

/** Splits and next-level fees for all 7 levels, handed to the database function as one plan. */
async function buildDistributionPlan(supabase) {
  const { data } = await supabase
    .from("seven_level_definitions")
    .select("level, max_members, proposed_fee_usd, upgrade_usd, donation_usd, income_usd, coin_reward, coin_lock, cash_income_usd")
    .in("level", PLAN_LEVELS)
    .then((r) => (r.error ? { data: null } : r));
  const byLevel = new Map((data ?? []).map((d) => [Number(d.level), d]));
  return PLAN_LEVELS.map((level) => ({
    ...splitFromDefinition(level, byLevel.get(level)),
    nextLevelFee: getLevelSpec(level).nextLevelFee,
  }));
}

/**
 * Distributes a level payment split (Upgrade, Donation, Cash Income, Coin Lock, Coin Reward) and
 * auto-upgrades (Rule 6 included) when the upgrade reserve covers the next level fee.
 *
 * The whole operation (distribution row, income ledger row, member totals, coin supply and the
 * upline cascade) runs in ONE database transaction (distribute_seven_level_payment, migration 0027):
 * it either fully happens or not at all. Returns { distributed, reason?, split, currentLevel, ... }.
 * `reason` is one of: invalid_parties, compensation_disabled, duplicate.
 */
export async function distributeLevelPaymentDetailed({
  supabase,
  beneficiaryUserId,
  payerUserId,
  level,
  isAutoUpgrade = false,
}) {
  getLevelSpec(level); // rejects an invalid level exactly like before
  if (!beneficiaryUserId || !payerUserId || beneficiaryUserId === payerUserId) {
    return { distributed: false, reason: "invalid_parties" };
  }
  const plan = await buildDistributionPlan(supabase);
  const { data, error } = await supabase.rpc("distribute_seven_level_payment", {
    p_beneficiary: beneficiaryUserId,
    p_payer: payerUserId,
    p_level: level,
    p_is_auto: Boolean(isAutoUpgrade),
    p_plan: plan,
  });
  if (error) throw new Error(error.message);
  return data;
}

/** Same as before: the result of a new distribution, or null when nothing was distributed. */
export async function distributeLevelPayment(args) {
  const result = await distributeLevelPaymentDetailed(args);
  if (!result?.distributed) return null;
  return { split: result.split, currentLevel: result.currentLevel, triggeredUpgrades: result.triggeredUpgrades };
}

/**
 * Joins a user to the 7-Level Affiliate Coin Plan ($25 pocket fee),
 * places them in the 2-wide tree under their sponsor (with BFS spillover),
 * propagates placements up to 7 ancestor levels, and distributes Level 1 payment.
 */
export async function joinSevenLevelPlan({
  supabase,
  userId,
  sponsorId = null,
  walletAddress = null,
  growthMode = "compounded",
}) {
  const { data: existing } = await supabase
    .from("seven_level_members")
    .select("*")
    .eq("user_id", userId)
    .maybeSingle();

  if (existing) {
    return { alreadyJoined: true, member: existing };
  }

  let resolvedSponsorId = sponsorId;
  if (!resolvedSponsorId) {
    const { data: prof } = await supabase
      .from("profiles")
      .select("sponsor_id")
      .eq("id", userId)
      .maybeSingle();
    resolvedSponsorId = prof?.sponsor_id ?? null;
  }

  if (resolvedSponsorId === userId) {
    resolvedSponsorId = null;
  }

  let directParentId = null;
  if (resolvedSponsorId) {
    directParentId = await findFirstAvailableTwoWideParent(supabase, resolvedSponsorId);
  }

  const { data: member, error: insErr } = await supabase
    .from("seven_level_members")
    .insert({
      user_id: userId,
      sponsor_id: resolvedSponsorId,
      tree_parent_id: directParentId,
      wallet_address: walletAddress,
      current_level: 1,
      pocket_paid_usd: SEVEN_LEVEL_PLAN_CONSTANTS.INITIAL_POCKET_FEE_USD,
      growth_mode: growthMode,
    })
    .select("*")
    .single();

  if (insErr) throw new Error(insErr.message);

  // Place into sponsor's 2-wide tree and up to 7 ancestor trees
  if (directParentId) {
    const ancestors = [];
    let cursor = directParentId;
    for (let hop = 1; hop <= SEVEN_LEVEL_PLAN_CONSTANTS.MAX_LEVELS && cursor; hop++) {
      ancestors.push({ rootId: cursor, level: hop });
      const { data: parentRow } = await supabase
        .from("seven_level_members")
        .select("tree_parent_id")
        .eq("user_id", cursor)
        .maybeSingle();
      cursor = parentRow?.tree_parent_id ?? null;
    }

    // Place from closest parent upward
    for (let i = 0; i < ancestors.length; i++) {
      const { rootId } = ancestors[i];
      const parentForRoot = i === 0 ? null : directParentId;
      await supabase.rpc("place_team_hierarchy_node", {
        p_root_user_id: rootId,
        p_member_user_id: userId,
        p_parent_user_id: parentForRoot,
        p_actor_id: userId,
      }).catch(() => null);
    }

    // Level 1 payment ($25) goes to directParentId
    await distributeLevelPayment({
      supabase,
      beneficiaryUserId: directParentId,
      payerUserId: userId,
      level: 1,
      isAutoUpgrade: false,
    });
  }

  return { alreadyJoined: false, member };
}

/**
 * Accrues daily locked coin growth for members with locked coins. Formulas are unchanged.
 *
 * Safe against repeats: only whole days that have really elapsed since last_growth_at are accrued
 * (`days` is just an upper cap, never a way to force more), last_growth_at advances by exactly the
 * days accrued (a partial day is kept for next time), and the write is a compare-and-set in the
 * database (apply_seven_level_growth) so two simultaneous runs cannot both accrue.
 */
export async function accrueDailyLockedCoinGrowth({ supabase, days = null, now = new Date() }) {
  const [{ data: members, error }, { data: supplyRow }] = await Promise.all([
    supabase
      .from("seven_level_members")
      .select("user_id, total_locked_coin_principal, total_locked_coin_current, growth_mode, last_growth_at"),
    supabase
      .from("seven_level_coin_supply")
      .select("daily_growth_rate")
      .eq("id", 1)
      .maybeSingle()
      .then((r) => (r.error ? { data: null } : r)),
  ]);

  if (error) throw new Error(error.message);

  const dailyRate = Number(supplyRow?.daily_growth_rate ?? SEVEN_LEVEL_PLAN_CONSTANTS.DAILY_GROWTH_RATE);
  let updatedCount = 0;
  let skippedCount = 0;
  let totalGrowthAdded = 0;

  for (const m of members ?? []) {
    const current = Number(m.total_locked_coin_current || 0);
    const principal = Number(m.total_locked_coin_principal || 0);
    if (current <= 0) continue;

    const elapsedDays = Math.floor((now.getTime() - new Date(m.last_growth_at).getTime()) / 86_400_000);
    const accrueDays = days !== null ? Math.min(days, elapsedDays) : elapsedDays;
    if (!Number.isFinite(accrueDays) || accrueDays < 1) continue;

    const growth =
      m.growth_mode === "simple"
        ? Math.round(principal * dailyRate * accrueDays * 1_000_000) / 1_000_000
        : Math.round((current * Math.pow(1 + dailyRate, accrueDays) - current) * 1_000_000) / 1_000_000;

    if (growth <= 0) continue;

    const { data: applied, error: applyErr } = await supabase.rpc("apply_seven_level_growth", {
      p_user: m.user_id,
      p_expected_last_growth: m.last_growth_at instanceof Date ? m.last_growth_at.toISOString() : m.last_growth_at,
      p_days: accrueDays,
      p_growth: growth,
    });
    if (applyErr) throw new Error(applyErr.message);
    if (applied !== true) {
      skippedCount += 1; // someone else accrued first, or the time had not really elapsed
      continue;
    }

    updatedCount += 1;
    totalGrowthAdded += growth;
  }

  return { updatedCount, skippedCount, totalGrowthAdded };
}
