/**
 * 7-Level Affiliate Coin Plan — Exact PDF Specification Engine
 * Implemented 100% as-is from "7-Level Affiliate Coin Plan: Full Flow Explained".
 */

export const SEVEN_LEVEL_PLAN_CONSTANTS = Object.freeze({
  MAX_LEVELS: 7,
  TREE_WIDTH: 2,
  TOTAL_SPOTS: 254,
  INITIAL_POCKET_FEE_USD: 25,
  TOTAL_UPGRADE_FEES_USD: 7950,
  TOTAL_COIN_SUPPLY: 10_000_000, // 1 crore coins
  DAILY_GROWTH_RATE: 0.001, // 0.10% daily (~3% monthly)
  MONTHLY_GROWTH_RATE_APPROX: 0.03,
  AUTO_MOVE_AFTER_LEVEL: 2, // Rule 6: after completing Levels 1 and 2, ID moves into Level 3 automatically
  BLOCKCHAIN: "BNB Chain",
});

export const SEVEN_LEVEL_PLAN = Object.freeze([
  Object.freeze({
    level: 1,
    name: "Level 1",
    people: 2,
    totalPeopleSoFar: 2,
    feeEach: 25,
    collected: 50,
    upgrade: 20, // exact Level 2 fee
    donation: 3,
    income: 25,
    coin: 2, // taken from $50 (50 - 2 = 48)
    coinDeductedFromCollected: true,
    coinLock: 12.5, // 50% of income
    lockPercent: 50,
    cashIncome: 12.5,
    nextLevelFee: 20,
    upgradePerPerson: 10,
    donationPerPerson: 1.5,
    incomePerPerson: 12.5,
    coinPerPerson: 1,
    coinLockPerPerson: 6.25,
    cashIncomePerPerson: 6.25,
  }),
  Object.freeze({
    level: 2,
    name: "Level 2",
    people: 4,
    totalPeopleSoFar: 6,
    feeEach: 20,
    collected: 80,
    upgrade: 35, // exact Level 3 fee
    donation: 5,
    income: 40,
    coin: 4, // shown on top
    coinDeductedFromCollected: false,
    coinLock: 20, // 50% of income
    lockPercent: 50,
    cashIncome: 20,
    nextLevelFee: 35,
    upgradePerPerson: 8.75,
    donationPerPerson: 1.25,
    incomePerPerson: 10,
    coinPerPerson: 1,
    coinLockPerPerson: 5,
    cashIncomePerPerson: 5,
  }),
  Object.freeze({
    level: 3,
    name: "Level 3",
    people: 8,
    totalPeopleSoFar: 14,
    feeEach: 35,
    collected: 280,
    upgrade: 70, // exact Level 4 fee
    donation: 10,
    income: 200,
    coin: 6,
    coinDeductedFromCollected: false,
    coinLock: 100, // 50% of income
    lockPercent: 50,
    cashIncome: 100,
    nextLevelFee: 70,
    upgradePerPerson: 8.75,
    donationPerPerson: 1.25,
    incomePerPerson: 25,
    coinPerPerson: 0.75,
    coinLockPerPerson: 12.5,
    cashIncomePerPerson: 12.5,
  }),
  Object.freeze({
    level: 4,
    name: "Level 4",
    people: 16,
    totalPeopleSoFar: 30,
    feeEach: 70,
    collected: 1120,
    upgrade: 300, // exact Level 5 fee
    donation: 20,
    income: 800,
    coin: 8,
    coinDeductedFromCollected: false,
    coinLock: 400, // 50% of income
    lockPercent: 50,
    cashIncome: 400,
    nextLevelFee: 300,
    upgradePerPerson: 18.75,
    donationPerPerson: 1.25,
    incomePerPerson: 50,
    coinPerPerson: 0.5,
    coinLockPerPerson: 25,
    cashIncomePerPerson: 25,
  }),
  Object.freeze({
    level: 5,
    name: "Level 5",
    people: 32,
    totalPeopleSoFar: 62,
    feeEach: 300,
    collected: 9600,
    upgrade: 1500, // exact Level 6 fee
    donation: 100,
    income: 8000,
    coin: 100,
    coinDeductedFromCollected: false,
    coinLock: 1000, // 12.5% of income
    lockPercent: 12.5,
    cashIncome: 7000,
    nextLevelFee: 1500,
    upgradePerPerson: 46.875,
    donationPerPerson: 3.125,
    incomePerPerson: 250,
    coinPerPerson: 3.125,
    coinLockPerPerson: 31.25,
    cashIncomePerPerson: 218.75,
  }),
  Object.freeze({
    level: 6,
    name: "Level 6",
    people: 64,
    totalPeopleSoFar: 126,
    feeEach: 1500,
    collected: 96000,
    upgrade: 6000, // exact Level 7 fee
    donation: 1000,
    income: 90000,
    coin: 420,
    coinDeductedFromCollected: false,
    coinLock: 3000, // 3.33% of income
    lockPercent: 3.33,
    cashIncome: 87000,
    nextLevelFee: 6000,
    upgradePerPerson: 93.75,
    donationPerPerson: 15.625,
    incomePerPerson: 1406.25,
    coinPerPerson: 6.5625,
    coinLockPerPerson: 46.875,
    cashIncomePerPerson: 1359.375,
  }),
  Object.freeze({
    level: 7,
    name: "Level 7",
    people: 128,
    totalPeopleSoFar: 254,
    feeEach: 6000,
    collected: 768000,
    upgrade: 0,
    donation: 68000,
    income: 700000,
    coin: 1400,
    coinDeductedFromCollected: false,
    coinLock: 7000, // 1.00% of income
    lockPercent: 1.0,
    cashIncome: 693000,
    nextLevelFee: 0,
    upgradePerPerson: 0,
    donationPerPerson: 531.25,
    incomePerPerson: 5468.75,
    coinPerPerson: 10.9375,
    coinLockPerPerson: 54.6875,
    cashIncomePerPerson: 5414.0625,
  }),
]);

export const PLAN_TOTALS = Object.freeze({
  people: 254,
  collected: 875130,
  upgrade: 7925,
  donation: 69138,
  income: 799065,
  coin: 1940,
  coinLock: 11532.5,
  cashIncome: 787532.5,
});

export function getLevelSpec(level) {
  const num = Number(level);
  if (!Number.isInteger(num) || num < 1 || num > 7) {
    throw new Error(`Invalid level: ${level}. Must be 1..7`);
  }
  return SEVEN_LEVEL_PLAN[num - 1];
}

export function splitLevelPayment(level) {
  const spec = getLevelSpec(level);
  return {
    level: spec.level,
    feePaid: spec.feeEach,
    upgrade: spec.upgradePerPerson,
    donation: spec.donationPerPerson,
    income: spec.incomePerPerson,
    coin: spec.coinPerPerson,
    coinLock: spec.coinLockPerPerson,
    cashIncome: spec.cashIncomePerPerson,
  };
}

/**
 * Computes locked coin growth at 0.10% per day.
 * @param {number} principal
 * @param {number} days
 * @param {'simple' | 'compounded'} [mode='compounded']
 */
export function computeLockedCoinGrowth(principal, days, mode = "compounded") {
  const p = Number(principal) || 0;
  const d = Math.max(0, Number(days) || 0);
  const r = SEVEN_LEVEL_PLAN_CONSTANTS.DAILY_GROWTH_RATE;
  if (p <= 0 || d === 0) {
    return { principal: p, total: p, growth: 0, days: d, mode };
  }
  const total = mode === "simple" ? p * (1 + r * d) : p * Math.pow(1 + r, d);
  const roundedTotal = Math.round(total * 1_000_000) / 1_000_000;
  return {
    principal: p,
    total: roundedTotal,
    growth: Math.round((roundedTotal - p) * 1_000_000) / 1_000_000,
    days: d,
    mode,
  };
}

export function projectLockedCoinGrowth(principal = 1000) {
  const horizons = [30, 90, 180, 365];
  return horizons.map((days) => ({
    days,
    simple: computeLockedCoinGrowth(principal, days, "simple").total,
    compounded: computeLockedCoinGrowth(principal, days, "compounded").total,
  }));
}

export function simulateFullMemberJourney() {
  let cumulativeIncome = 0;
  let cumulativeCashIncome = 0;
  let cumulativeCoinLock = 0;
  let cumulativeCoin = 0;
  return SEVEN_LEVEL_PLAN.map((spec) => {
    cumulativeIncome += spec.income;
    cumulativeCashIncome += spec.cashIncome;
    cumulativeCoinLock += spec.coinLock;
    cumulativeCoin += spec.coin;
    return {
      level: spec.level,
      entryFee: spec.feeEach,
      entrySource: spec.level === 1 ? "pocket" : `Level ${spec.level - 1} upgrade`,
      peopleAtLevel: spec.people,
      collected: spec.collected,
      incomeAtLevel: spec.income,
      cashIncomeAtLevel: spec.cashIncome,
      coinLockAtLevel: spec.coinLock,
      coinAtLevel: spec.coin,
      donationAtLevel: spec.donation,
      upgradeKeptAside: spec.upgrade,
      totalIncomeSoFar: cumulativeIncome,
      totalCashIncomeSoFar: cumulativeCashIncome,
      totalCoinLockSoFar: cumulativeCoinLock,
      totalCoinSoFar: cumulativeCoin,
    };
  });
}
