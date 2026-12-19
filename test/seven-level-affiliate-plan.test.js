import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import {
  PLAN_TOTALS,
  SEVEN_LEVEL_PLAN,
  SEVEN_LEVEL_PLAN_CONSTANTS,
  computeLockedCoinGrowth,
  projectLockedCoinGrowth,
  simulateFullMemberJourney,
  splitLevelPayment,
} from "../src/lib/seven-level-plan.js";
import {
  accrueDailyLockedCoinGrowth,
  distributeLevelPayment,
  joinSevenLevelPlan,
} from "../src/lib/seven-level-service.js";

test("PDF exact level table, totals, and per-person splits match 100%", () => {
  assert.equal(SEVEN_LEVEL_PLAN.length, 7);
  assert.equal(SEVEN_LEVEL_PLAN_CONSTANTS.TOTAL_SPOTS, 254);
  assert.equal(SEVEN_LEVEL_PLAN_CONSTANTS.INITIAL_POCKET_FEE_USD, 25);
  assert.equal(SEVEN_LEVEL_PLAN_CONSTANTS.TOTAL_UPGRADE_FEES_USD, 7950);
  assert.equal(SEVEN_LEVEL_PLAN_CONSTANTS.TOTAL_COIN_SUPPLY, 10_000_000);
  assert.equal(SEVEN_LEVEL_PLAN_CONSTANTS.DAILY_GROWTH_RATE, 0.001);
  assert.equal(SEVEN_LEVEL_PLAN_CONSTANTS.BLOCKCHAIN, "BNB Chain");

  const sums = SEVEN_LEVEL_PLAN.reduce(
    (acc, l) => ({
      people: acc.people + l.people,
      collected: acc.collected + l.collected,
      upgrade: acc.upgrade + l.upgrade,
      donation: acc.donation + l.donation,
      income: acc.income + l.income,
      coin: acc.coin + l.coin,
      coinLock: acc.coinLock + l.coinLock,
      cashIncome: acc.cashIncome + l.cashIncome,
    }),
    { people: 0, collected: 0, upgrade: 0, donation: 0, income: 0, coin: 0, coinLock: 0, cashIncome: 0 }
  );

  assert.deepEqual(sums, PLAN_TOTALS);

  // Per-person splits for Level 1..7
  const l1 = splitLevelPayment(1);
  assert.equal(l1.feePaid, 25);
  assert.equal(l1.upgrade, 10);
  assert.equal(l1.donation, 1.5);
  assert.equal(l1.income, 12.5);
  assert.equal(l1.coin, 1);
  assert.equal(l1.coinLock, 6.25);
  assert.equal(l1.cashIncome, 6.25);

  const l7 = splitLevelPayment(7);
  assert.equal(l7.feePaid, 6000);
  assert.equal(l7.upgrade, 0);
  assert.equal(l7.donation, 531.25);
  assert.equal(l7.income, 5468.75);
  assert.equal(l7.coinLock, 54.6875);

  const journey = simulateFullMemberJourney();
  assert.equal(journey[6].totalIncomeSoFar, 799065);
  assert.equal(journey[6].totalCoinLockSoFar, 11532.5);
  assert.equal(journey[6].totalCoinSoFar, 1940);
});

test("Locked coin growth 0.10% daily matches PDF 1,000 coin table (30/90/180/365 days)", () => {
  const proj = projectLockedCoinGrowth(1000);
  assert.equal(proj[0].days, 30);
  assert.equal(proj[0].simple, 1030);
  assert.equal(Number(proj[0].compounded.toFixed(1)), 1030.4);

  assert.equal(proj[1].days, 90);
  assert.equal(proj[1].simple, 1090);
  assert.equal(Number(proj[1].compounded.toFixed(1)), 1094.1);

  assert.equal(proj[2].days, 180);
  assert.equal(proj[2].simple, 1180);
  assert.equal(Number(proj[2].compounded.toFixed(1)), 1197.1);

  assert.equal(proj[3].days, 365);
  assert.equal(proj[3].simple, 1365);
  assert.equal(Number(proj[3].compounded.toFixed(1)), 1440.3);

  const zero = computeLockedCoinGrowth(0, 30, "compounded");
  assert.equal(zero.total, 0);
});

test("PGlite SQL 0025 + Service: join ($25), 2-wide placement, auto-upgrade L1->L2, Rule 6 auto-move L3, daily growth", async () => {
  const pg = new PGlite();
  await pg.exec(`
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY, email text, raw_user_meta_data jsonb DEFAULT '{}'::jsonb);
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid AS $$ SELECT NULL::uuid; $$ LANGUAGE sql STABLE;
    DO $$ BEGIN CREATE ROLE anon; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    DO $$ BEGIN CREATE ROLE authenticated; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    DO $$ BEGIN CREATE ROLE service_role; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
  `);
  const baseline = fs
    .readFileSync(path.resolve("sql/BASELINE.sql"), "utf8")
    .replace(/CREATE EXTENSION IF NOT EXISTS[^;]*;/gi, "")
    .replace(/CREATE INDEX IF NOT EXISTS \S+\s+ON public\.profiles USING gin \([^)]+gin_trgm_ops\);/gi, "");
  await pg.exec(baseline);

  const supply = await pg.query("SELECT * FROM public.seven_level_coin_supply WHERE id = 1");
  assert.equal(Number(supply.rows[0].total_supply), 10_000_000);
  assert.equal(supply.rows[0].blockchain, "BNB Chain");
  assert.equal(Number(supply.rows[0].daily_growth_rate), 0.001);

  // Real SQL behind the service: the distribution is now one database transaction (0026 + 0027).
  await pg.exec(fs.readFileSync(path.resolve("sql/0026_seven_level_income_ledger.sql"), "utf8"));
  await pg.exec(fs.readFileSync(path.resolve("sql/0027_seven_level_atomic_distribution.sql"), "utf8"));
  const { makeSupabase } = await import("./helpers/pg-supabase.js");
  const fakeSupabase = makeSupabase(pg);

  const [u0, u1, u2, ...extraPayers] = Array.from({ length: 7 }, () => randomUUID());
  for (const id of [u0, u1, u2, ...extraPayers]) {
    await pg.query("INSERT INTO auth.users (id, email) VALUES ($1,$2)", [id, `plan-${id}@example.com`]);
  }
  await pg.query("UPDATE public.profiles SET sponsor_id=$1 WHERE id IN ($2,$3)", [u0, u1, u2]);

  await joinSevenLevelPlan({ supabase: fakeSupabase, userId: u0, walletAddress: "0x1111111111111111111111111111111111111111" });
  await joinSevenLevelPlan({ supabase: fakeSupabase, userId: u1, sponsorId: u0 });
  await joinSevenLevelPlan({ supabase: fakeSupabase, userId: u2, sponsorId: u0 });

  const loadRoot = async () => (await pg.query("SELECT * FROM public.seven_level_members WHERE user_id=$1", [u0])).rows[0];
  let rootMember = await loadRoot();

  // After 2 Level 1 joiners ($25 each = $50): upgrade_reserve collected $20 -> auto-upgraded to Level 2!
  assert.equal(rootMember.current_level, 2);
  assert.equal(Number(rootMember.upgrade_reserve_usd), 0);
  assert.equal(Number(rootMember.total_upgrade_spent_usd), 20);
  assert.equal(Number(rootMember.total_income_usd), 25);
  assert.equal(Number(rootMember.total_locked_coin_principal), 12.5);
  assert.equal(Number(rootMember.total_cash_income_usd), 12.5);
  assert.equal(Number(rootMember.total_donation_usd), 3);
  assert.equal(Number(rootMember.total_coin_reward), 2);

  // Simulate 4 Level 2 payments to root -> triggers Rule 6 auto-move to Level 3!
  for (let i = 0; i < 4; i++) {
    await distributeLevelPayment({ supabase: fakeSupabase, beneficiaryUserId: u0, payerUserId: extraPayers[i], level: 2, isAutoUpgrade: true });
  }
  rootMember = await loadRoot();
  assert.equal(rootMember.current_level, 3);
  assert.equal(rootMember.auto_moved_to_level_3, true);
  assert.equal(Number(rootMember.total_upgrade_spent_usd), 55); // 20 + 35

  // Accrue 30 days of 0.10% daily locked coin growth
  // (growth only accrues time that has really elapsed, so move the clock back 30 days first)
  await pg.query("UPDATE public.seven_level_members SET last_growth_at = date_trunc('milliseconds', now() - interval '30 days 1 hour')");
  const beforeCoins = Number((await loadRoot()).total_locked_coin_current);
  const growthRes = await accrueDailyLockedCoinGrowth({ supabase: fakeSupabase, days: 30 });
  assert.ok(growthRes.updatedCount >= 1);
  assert.ok(Number((await loadRoot()).total_locked_coin_current) > beforeCoins);

  await pg.close();
});
