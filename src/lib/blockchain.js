import { createPublicClient, formatUnits, http, parseAbi, parseEventLogs } from "viem";
import { config } from "../config.js";

export const PLATFORM_TOKEN_ABI = parseAbi([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 value) returns (bool)",
  "function transfer(address to, uint256 value) returns (bool)",
  "function getOwner() view returns (address)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event Approval(address indexed owner, address indexed spender, uint256 value)",
]);

export const TOKEN_LOCK_VAULT_ABI = parseAbi([
  "function token() view returns (address)",
  "function nextPositionId() view returns (uint256)",
  "function totalLocked() view returns (uint256)",
  "function allowedLockDays(uint16 lockDays) view returns (bool)",
  "function lock(uint256 amount, uint16 lockDays) returns (uint256 positionId)",
  "function unlock(uint256 positionId)",
  "event TokensLocked(uint256 indexed positionId, address indexed owner, uint256 amount, uint16 lockDays, uint64 lockedAt, uint64 unlockTime)",
  "event TokensUnlocked(uint256 indexed positionId, address indexed owner, uint256 amount, uint64 unlockedAt)",
  "event LockDurationUpdated(uint16 indexed lockDays, bool allowed)",
]);

export function isBlockchainConfigured() {
  return Boolean(config.RPC_URL && config.TOKEN_CONTRACT_ADDRESS && config.LOCK_CONTRACT_ADDRESS);
}

export function isTokenConfigured() {
  return Boolean(config.RPC_URL && config.TOKEN_CONTRACT_ADDRESS);
}

export function isTreasuryConfigured() {
  return Boolean(isTokenConfigured() && config.TREASURY_WALLET_ADDRESS);
}

/**
 * Checks whether a transaction hash has already been recorded across any
 * financial workflow (deposits, payments, donations, staking, withdrawals).
 */
export async function isTxHashAlreadyUsed(supabase, txHash) {
  const normalized = String(txHash ?? "").trim().toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(normalized)) return false;

  const checks = [
    supabase.from("payment_verifications").select("id").ilike("tx_hash", normalized).limit(1).maybeSingle(),
    supabase.from("donations").select("id").ilike("tx_hash", normalized).limit(1).maybeSingle(),
    supabase.from("staking_positions").select("id").ilike("stake_tx_hash", normalized).limit(1).maybeSingle(),
    supabase.from("staking_positions").select("id").ilike("unstake_tx_hash", normalized).limit(1).maybeSingle(),
    supabase.from("withdrawal_requests").select("id").ilike("tx_hash", normalized).limit(1).maybeSingle(),
    supabase.from("ledger_entries").select("id").eq("ref_type", "deposit").ilike("ref_id", normalized).limit(1).maybeSingle(),
  ];

  const results = await Promise.all(
    checks.map((p) =>
      Promise.resolve(p)
        .then((r) => (r && !r.error ? Boolean(r.data) : false))
        .catch(() => false)
    )
  );
  return results.some(Boolean);
}

export function getPublicClient() {
  if (!config.RPC_URL) {
    throw new Error("RPC_URL is not configured");
  }
  return createPublicClient({
    transport: http(config.RPC_URL),
  });
}

async function fetchVerifiedReceipt(txHash) {
  const client = getPublicClient();
  const [chainId, receipt, currentBlock] = await Promise.all([
    client.getChainId(),
    client.getTransactionReceipt({ hash: txHash }).catch((e) => {
      if (e?.name === "TransactionReceiptNotFoundError") return null;
      throw e;
    }),
    client.getBlockNumber(),
  ]);

  if (chainId !== config.CHAIN_ID) {
    const err = new Error(`RPC chain mismatch (expected ${config.CHAIN_ID}, got ${chainId})`);
    err.status = 503;
    throw err;
  }

  if (!receipt || receipt.status !== "success") {
    const err = new Error("Transaction failed or not found on-chain");
    err.status = 400;
    // PENDING: not mined yet (safe to retry). REVERTED: mined and failed (final).
    err.code = receipt ? "REVERTED" : "PENDING";
    throw err;
  }

  const confirmations = currentBlock >= receipt.blockNumber ? Number(currentBlock - receipt.blockNumber + 1n) : 0;
  if (confirmations < config.CONFIRMATIONS_REQUIRED) {
    const err = new Error(
      `Insufficient confirmations (${confirmations}/${config.CONFIRMATIONS_REQUIRED}) to guard against chain reorganizations`
    );
    err.status = 409;
    err.code = "PENDING";
    throw err;
  }

  return { receipt, confirmations };
}

/**
 * Verifies an on-chain TokenLockVault transaction receipt with confirmation-depth
 * reorg protection and decoded event validation. Fails closed if unconfigured.
 */
export async function verifyVaultTransaction({ txHash, expectedEventName, expectedSender }) {
  if (!isBlockchainConfigured()) {
    const err = new Error("Blockchain verification is not configured");
    err.status = 503;
    throw err;
  }

  const { receipt, confirmations } = await fetchVerifiedReceipt(txHash);
  const vaultAddr = config.LOCK_CONTRACT_ADDRESS.toLowerCase();

  if (!receipt.to || receipt.to.toLowerCase() !== vaultAddr) {
    const err = new Error("Transaction target does not match configured lock vault");
    err.status = 400;
    throw err;
  }

  if (expectedSender && receipt.from.toLowerCase() !== expectedSender.toLowerCase()) {
    const err = new Error("Transaction sender does not match authenticated wallet");
    err.status = 403;
    throw err;
  }

  const parsed = parseEventLogs({
    abi: TOKEN_LOCK_VAULT_ABI,
    logs: receipt.logs.filter((l) => l.address.toLowerCase() === vaultAddr),
    eventName: expectedEventName,
  });

  if (parsed.length === 0) {
    const err = new Error(`Expected ${expectedEventName} event not found in transaction logs`);
    err.status = 400;
    throw err;
  }

  const event = parsed[0];
  if (expectedSender && event.args?.owner && event.args.owner.toLowerCase() !== expectedSender.toLowerCase()) {
    const err = new Error("Event owner does not match authenticated wallet");
    err.status = 403;
    throw err;
  }

  return {
    receipt,
    confirmations,
    event,
    args: event.args,
  };
}

/**
 * Verifies an ERC-20 Transfer event on the configured PlatformToken contract.
 */
export async function verifyTokenTransfer({ txHash, expectedSender, expectedRecipient, decimals = 18 }) {
  if (!isTokenConfigured()) {
    const err = new Error("Token contract verification is not configured");
    err.status = 503;
    throw err;
  }

  const { receipt, confirmations } = await fetchVerifiedReceipt(txHash);
  const tokenAddr = config.TOKEN_CONTRACT_ADDRESS.toLowerCase();

  if (!receipt.to || receipt.to.toLowerCase() !== tokenAddr) {
    const err = new Error("Transaction target does not match configured token contract");
    err.status = 400;
    throw err;
  }

  if (expectedSender && receipt.from.toLowerCase() !== expectedSender.toLowerCase()) {
    const err = new Error("Transaction sender does not match authenticated wallet");
    err.status = 403;
    throw err;
  }

  const parsed = parseEventLogs({
    abi: PLATFORM_TOKEN_ABI,
    logs: receipt.logs.filter((l) => l.address.toLowerCase() === tokenAddr),
    eventName: "Transfer",
  });

  const matching = parsed.find((ev) => {
    const fromOk = !expectedSender || ev.args.from.toLowerCase() === expectedSender.toLowerCase();
    const toOk = !expectedRecipient || ev.args.to.toLowerCase() === expectedRecipient.toLowerCase();
    return fromOk && toOk;
  });

  if (!matching) {
    const err = new Error("Matching token Transfer event not found in transaction logs");
    err.status = 400;
    throw err;
  }

  return {
    receipt,
    confirmations,
    event: matching,
    amountFormatted: formatUnits(matching.args.value, decimals),
    amountWei: matching.args.value,
  };
}

// ─── Wallet balances, gas estimation, reserves and reorg detection ───────────

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
export const isAddress = (v) => typeof v === "string" && ADDRESS_RE.test(v);

/** Live on-chain token balance (18-decimal string). Fails closed if unconfigured. */
export async function getOnChainTokenBalance(address, { client } = {}) {
  if (!isTokenConfigured()) {
    const err = new Error("Token contract is not configured");
    err.status = 503;
    throw err;
  }
  const c = client ?? getPublicClient();
  const [raw, blockNumber] = await Promise.all([
    c.readContract({ address: config.TOKEN_CONTRACT_ADDRESS, abi: PLATFORM_TOKEN_ABI, functionName: "balanceOf", args: [address] }),
    c.getBlockNumber(),
  ]);
  return { balance: formatUnits(raw, 18), raw, blockNumber };
}

/** Gas/fee estimate for an ERC-20 transfer, including the fee in native currency (wei). */
export async function estimateTokenTransfer({ from, to, amountWei }, { client } = {}) {
  if (!isTokenConfigured()) {
    const err = new Error("Token contract is not configured");
    err.status = 503;
    throw err;
  }
  const c = client ?? getPublicClient();
  const [gas, gasPrice] = await Promise.all([
    c.estimateContractGas({
      address: config.TOKEN_CONTRACT_ADDRESS,
      abi: PLATFORM_TOKEN_ABI,
      functionName: "transfer",
      args: [to, amountWei],
      account: from,
    }),
    c.getGasPrice(),
  ]);
  return { gas, gasPrice, feeWei: gas * gasPrice, fee: formatUnits(gas * gasPrice, 18) };
}

/** Observes the treasury's real on-chain balance; this is the ONLY accepted reserve evidence. */
export async function observeTreasuryReserve({ client } = {}) {
  if (!isTreasuryConfigured()) {
    const err = new Error("Treasury wallet is not configured");
    err.status = 503;
    throw err;
  }
  const c = client ?? getPublicClient();
  const [chainId, raw, blockNumber] = await Promise.all([
    c.getChainId(),
    c.readContract({ address: config.TOKEN_CONTRACT_ADDRESS, abi: PLATFORM_TOKEN_ABI, functionName: "balanceOf", args: [config.TREASURY_WALLET_ADDRESS] }),
    c.getBlockNumber(),
  ]);
  if (chainId !== config.CHAIN_ID) {
    const err = new Error(`RPC chain mismatch (expected ${config.CHAIN_ID}, got ${chainId})`);
    err.status = 503;
    throw err;
  }
  return {
    chain_id: chainId,
    token_address: config.TOKEN_CONTRACT_ADDRESS,
    holder_address: config.TREASURY_WALLET_ADDRESS,
    verified_balance: formatUnits(raw, 18),
    block_number: Number(blockNumber),
  };
}

/**
 * Chain-reorganisation reconciliation: compares stored event block hashes with the canonical chain.
 * Returns the ids whose block hash no longer matches (to be marked `orphaned`).
 */
export async function findReorgedEvents(events, { client } = {}) {
  const c = client ?? getPublicClient();
  const orphaned = [];
  const cache = new Map();
  for (const ev of events) {
    const key = String(ev.block_number);
    if (!cache.has(key)) {
      const block = await c.getBlock({ blockNumber: BigInt(ev.block_number) }).catch(() => null);
      cache.set(key, block?.hash?.toLowerCase() ?? null);
    }
    const canonical = cache.get(key);
    if (canonical && canonical !== String(ev.block_hash).toLowerCase()) orphaned.push(ev.id);
  }
  return orphaned;
}

/** Verifies an ERC-20 Transfer on an arbitrary configured token (e.g. the presale payment stablecoin). */
export async function verifyErc20Transfer({ txHash, tokenAddress, expectedSender, expectedRecipient, decimals = 18 }) {
  if (!config.RPC_URL || !tokenAddress) {
    const err = new Error("Payment token verification is not configured");
    err.status = 503;
    throw err;
  }
  const { receipt, confirmations } = await fetchVerifiedReceipt(txHash);
  const addr = tokenAddress.toLowerCase();
  if (!receipt.to || receipt.to.toLowerCase() !== addr) {
    const err = new Error("Transaction target does not match the configured payment token");
    err.status = 400;
    throw err;
  }
  const parsed = parseEventLogs({ abi: PLATFORM_TOKEN_ABI, logs: receipt.logs.filter((l) => l.address.toLowerCase() === addr), eventName: "Transfer" });
  const matching = parsed.find(
    (ev) =>
      (!expectedSender || ev.args.from.toLowerCase() === expectedSender.toLowerCase()) &&
      (!expectedRecipient || ev.args.to.toLowerCase() === expectedRecipient.toLowerCase()),
  );
  if (!matching) {
    const err = new Error("Matching payment Transfer event not found in transaction logs");
    err.status = 400;
    throw err;
  }
  return { receipt, confirmations, event: matching, amountFormatted: formatUnits(matching.args.value, decimals), amountWei: matching.args.value };
}
