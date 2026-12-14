import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createPublicClient, createTestClient, createWalletClient, http, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";

process.env.SUPABASE_URL ||= "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY ||= "service-role-key";
process.env.JWT_SECRET ||= "test-secret-key-at-least-16-chars";
process.env.RESEND_API_KEY ||= "re_test_123";
process.env.EMAIL_FROM ||= "Test <test@example.com>";
process.env.FRONTEND_URL ||= "http://localhost:5173";

const { config } = await import("../src/config.js");
const { default: app } = await import("../src/app.js");
const { supabase } = await import("../src/supabase.js");

const RPC_PORT = 18545;
const RPC_URL = `http://127.0.0.1:${RPC_PORT}`;

// Standard deterministic Hardhat test accounts (never used on live networks)
const DEPLOYER_ACCOUNT = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const USER_ACCOUNT = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const BENEFICIARY_ADDR = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";

const tokenArtifact = JSON.parse(
  fs.readFileSync(path.resolve("../contracts/artifacts/contracts/PlatformToken.sol/PlatformToken.json"), "utf8")
);
const vaultArtifact = JSON.parse(
  fs.readFileSync(path.resolve("../contracts/artifacts/contracts/TokenLockVault.sol/TokenLockVault.json"), "utf8")
);

let hhProcess;
let server;
let base;
let tokenAddress;
let vaultAddress;
let publicClient;
let testClient;
let deployerWallet;
let userWallet;

const origConfig = {
  RPC_URL: config.RPC_URL,
  CHAIN_ID: config.CHAIN_ID,
  TOKEN_CONTRACT_ADDRESS: config.TOKEN_CONTRACT_ADDRESS,
  LOCK_CONTRACT_ADDRESS: config.LOCK_CONTRACT_ADDRESS,
  TREASURY_WALLET_ADDRESS: config.TREASURY_WALLET_ADDRESS,
  CONFIRMATIONS_REQUIRED: config.CONFIRMATIONS_REQUIRED,
};
const origSupabase = { from: supabase.from, rpc: supabase.rpc, getUser: supabase.auth.getUser };

const TEST_UID = randomUUID();
const BENEFICIARY_ID = randomUUID();
const dbState = {
  wallets: [{ id: randomUUID(), user_id: TEST_UID, address: USER_ACCOUNT.address.toLowerCase(), chain_id: 31337, is_primary: true }],
  staking_config: [{ id: randomUUID(), lock_days: 30, reward_rate_bps: 0, is_active: true }],
  staking_positions: [],
  notifications: [],
  donation_beneficiaries: [{ id: BENEFICIARY_ID, name: "Clean Water Initiative", wallet_address: BENEFICIARY_ADDR, is_active: true }],
  payment_verifications: [],
  donations: [],
};

async function waitForRpc(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      });
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("Hardhat node did not become ready in time");
}

before(async () => {
  hhProcess = spawn("npx", ["hardhat", "node", "--port", String(RPC_PORT)], {
    cwd: path.resolve("../contracts"),
    stdio: "ignore",
  });
  await waitForRpc(RPC_URL);

  const chain = { ...hardhat, rpcUrls: { default: { http: [RPC_URL] } } };
  publicClient = createPublicClient({ chain, transport: http(RPC_URL) });
  testClient = createTestClient({ chain, mode: "hardhat", transport: http(RPC_URL) });
  deployerWallet = createWalletClient({ account: DEPLOYER_ACCOUNT, chain, transport: http(RPC_URL) });
  userWallet = createWalletClient({ account: USER_ACCOUNT, chain, transport: http(RPC_URL) });

  // Deploy PlatformToken(name, symbol, initialHolder, initialOwner)
  const tokHash = await deployerWallet.deployContract({
    abi: tokenArtifact.abi,
    bytecode: tokenArtifact.bytecode,
    args: ["Nova Spark", "NSP", DEPLOYER_ACCOUNT.address, DEPLOYER_ACCOUNT.address],
  });
  tokenAddress = (await publicClient.waitForTransactionReceipt({ hash: tokHash })).contractAddress;

  // Deploy TokenLockVault(tokenAddress, initialOwner)
  const vaultHash = await deployerWallet.deployContract({
    abi: vaultArtifact.abi,
    bytecode: vaultArtifact.bytecode,
    args: [tokenAddress, DEPLOYER_ACCOUNT.address],
  });
  vaultAddress = (await publicClient.waitForTransactionReceipt({ hash: vaultHash })).contractAddress;

  // Fund user wallet with 2,000 tokens
  const fundHash = await deployerWallet.writeContract({
    address: tokenAddress,
    abi: tokenArtifact.abi,
    functionName: "transfer",
    args: [USER_ACCOUNT.address, parseUnits("2000", 18)],
  });
  await publicClient.waitForTransactionReceipt({ hash: fundHash });

  // Point backend config at local Hardhat node
  config.RPC_URL = RPC_URL;
  config.CHAIN_ID = 31337;
  config.TOKEN_CONTRACT_ADDRESS = tokenAddress;
  config.LOCK_CONTRACT_ADDRESS = vaultAddress;
  config.TREASURY_WALLET_ADDRESS = DEPLOYER_ACCOUNT.address;
  config.CONFIRMATIONS_REQUIRED = 2;

  // Mock Supabase persistence for the API server
  supabase.auth.getUser = async () => ({
    data: { user: { id: TEST_UID, email: "chain-user@example.com" } },
    error: null,
  });

  supabase.from = (table) => {
    const ops = [];
    const exec = () => {
      const rows = (dbState[table] ||= []);
      const has = (k) => ops.find(([op]) => op === k);
      const matches = (row) =>
        ops.every(([op, args]) => {
          if (op === "eq") return row[args[0]] === args[1];
          if (op === "ilike") return String(row[args[0]] ?? "").toLowerCase() === String(args[1] ?? "").toLowerCase();
          return true;
        });

      const ins = has("insert");
      if (ins) {
        const row = { id: randomUUID(), created_at: new Date().toISOString(), ...ins[1][0] };
        rows.push(row);
        return { data: has("select") ? row : null, error: null };
      }
      const upd = has("update");
      if (upd) {
        const matched = rows.filter(matches);
        matched.forEach((r) => Object.assign(r, upd[1][0]));
        return { data: has("select") ? matched[0] ?? null : null, error: null };
      }
      const found = rows.filter(matches);
      if (has("single") || has("maybeSingle")) {
        return { data: found[0] ?? null, error: null };
      }
      return { data: found, count: found.length, error: null };
    };
    const chainObj = new Proxy(
      {},
      {
        get: (_, prop) =>
          prop === "then"
            ? (res, rej) => Promise.resolve().then(exec).then(res, rej)
            : (...args) => (ops.push([prop, args]), chainObj),
      }
    );
    return chainObj;
  };

  supabase.rpc = async (name, params) => {
    if (name === "ledger_credit_deposit") {
      return {
        data: { id: randomUUID(), user_id: params.p_user_id, amount: params.p_amount, type: "deposit" },
        error: null,
      };
    }
    return { data: null, error: null };
  };

  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  Object.assign(config, origConfig);
  Object.assign(supabase, origSupabase);
  if (server) {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  if (hhProcess) {
    hhProcess.kill("SIGTERM");
  }
});

async function api(urlPath, method = "GET", body) {
  const res = await fetch(`${base}${urlPath}`, {
    method,
    headers: {
      authorization: "Bearer test-token",
      "content-type": "application/json",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

test("Genuine Hardhat integration: approve -> lock -> reorg guard -> record -> mature -> unlock -> record-unstake", async () => {
  // Approve TokenLockVault for 500 tokens
  const approveHash = await userWallet.writeContract({
    address: tokenAddress,
    abi: tokenArtifact.abi,
    functionName: "approve",
    args: [vaultAddress, parseUnits("500", 18)],
  });
  await publicClient.waitForTransactionReceipt({ hash: approveHash });

  // Lock 500 tokens for 30 days
  const lockHash = await userWallet.writeContract({
    address: vaultAddress,
    abi: vaultArtifact.abi,
    functionName: "lock",
    args: [parseUnits("500", 18), 30],
  });
  await publicClient.waitForTransactionReceipt({ hash: lockHash });

  // With only 1 confirmation, backend must reject with 409 (reorg protection)
  const tooEarly = await api("/api/user/staking/record", "POST", {
    amount: "999999", // tampered client amount (server must ignore & derive 500 from event!)
    walletAddress: USER_ACCOUNT.address,
    lockDays: 30,
    stakeTransactionHash: lockHash,
    rewardRate: 99,
    symbol: "NSP",
  });
  assert.equal(tooEarly.status, 409);

  // Mine 1 more block so confirmations >= 2
  await testClient.mine({ blocks: 1 });

  const recorded = await api("/api/user/staking/record", "POST", {
    amount: "999999",
    walletAddress: USER_ACCOUNT.address,
    lockDays: 30,
    stakeTransactionHash: lockHash,
    rewardRate: 99,
    symbol: "NSP",
  });
  assert.equal(recorded.status, 201);
  assert.equal(recorded.body.position.amount, "500"); // server-derived from TokensLocked event!
  assert.equal(recorded.body.position.on_chain_position_id, 1);
  assert.equal(recorded.body.position.reward_rate, 0); // server-derived from staking_config, not 99!

  // Replay protection: same tx hash rejected with 409
  const replay = await api("/api/user/staking/record", "POST", {
    walletAddress: USER_ACCOUNT.address,
    lockDays: 30,
    stakeTransactionHash: lockHash,
    symbol: "NSP",
  });
  assert.equal(replay.status, 409);

  // Advance EVM time by 31 days and unlock on-chain
  await testClient.increaseTime({ seconds: 31 * 86400 });
  await testClient.mine({ blocks: 1 });

  const unlockHash = await userWallet.writeContract({
    address: vaultAddress,
    abi: vaultArtifact.abi,
    functionName: "unlock",
    args: [1n],
  });
  await publicClient.waitForTransactionReceipt({ hash: unlockHash });
  await testClient.mine({ blocks: 1 });

  const unstakeRes = await api("/api/user/staking/record-unstake", "POST", {
    positionId: recorded.body.position.id,
    unstakeTransactionHash: unlockHash,
  });
  assert.equal(unstakeRes.status, 200);
  assert.equal(unstakeRes.body.position.status, "claimed");
});

test("Genuine Hardhat integration: on-chain token donation & deposit verification", async () => {
  const donHash = await userWallet.writeContract({
    address: tokenAddress,
    abi: tokenArtifact.abi,
    functionName: "transfer",
    args: [BENEFICIARY_ADDR, parseUnits("25", 18)],
  });
  await publicClient.waitForTransactionReceipt({ hash: donHash });
  await testClient.mine({ blocks: 1 });

  const donRes = await api("/api/user/donations", "POST", {
    beneficiaryId: BENEFICIARY_ID,
    amount: "25",
    currency: "NSP",
    txHash: donHash,
    walletAddress: USER_ACCOUNT.address,
  });
  assert.equal(donRes.status, 201);
  assert.equal(donRes.body.donation.amount, "25");
  assert.equal(donRes.body.donation.payment_status, "verified");
  assert.match(donRes.body.donation.receipt_number, /^DON-\d{8}-/);

  // Reusing donation txHash for deposit-verify must be rejected (409)
  const replayDepRes = await api("/api/user/wallets/deposit-verify", "POST", {
    txHash: donHash,
    walletAddress: USER_ACCOUNT.address,
    chainId: 31337,
    symbol: "NSP",
  });
  assert.equal(replayDepRes.status, 409);

  // Genuine deposit transfer to configured treasury wallet
  const treasuryDepositHash = await userWallet.writeContract({
    address: tokenAddress,
    abi: tokenArtifact.abi,
    functionName: "transfer",
    args: [DEPLOYER_ACCOUNT.address, parseUnits("40", 18)],
  });
  await publicClient.waitForTransactionReceipt({ hash: treasuryDepositHash });
  await testClient.mine({ blocks: 1 });

  const depRes = await api("/api/user/wallets/deposit-verify", "POST", {
    txHash: treasuryDepositHash,
    walletAddress: USER_ACCOUNT.address,
    chainId: 31337,
    symbol: "NSP",
  });
  assert.equal(depRes.status, 201);
  assert.equal(depRes.body.amount, "40");
});
