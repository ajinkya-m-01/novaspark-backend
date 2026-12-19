import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
  SUPABASE_URL: z.string().min(1, "SUPABASE_URL is required"),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1, "SUPABASE_SERVICE_ROLE_KEY is required"),
  JWT_SECRET: z.string().min(16, "JWT_SECRET is required (min 16 chars)"),
  RESEND_API_KEY: z.string().min(1, "RESEND_API_KEY is required"),
  EMAIL_FROM: z.string().min(1, "EMAIL_FROM is required"),
  FRONTEND_URL: z.string().min(1, "FRONTEND_URL is required"),
  PORT: z.coerce.number().default(4000),
  CORS_ORIGIN: z.string().default("http://localhost:5173"),
  ADMIN_EMAIL: z.string().email().or(z.literal("")).default(""),
  SUPABASE_STORAGE_BUCKET_KYC: z.string().default("kyc-documents"),
  SUPABASE_STORAGE_BUCKET_SUPPORT: z.string().default("support-attachments"),
  NODE_ENV: z.string().default("production"),
  TRUST_PROXY: z.string().default(""),
  // EVM chain id used for wallet sign-in & contract verification (97 = BSC testnet, 56 = BSC mainnet)
  CHAIN_ID: z.coerce.number().int().positive().default(97),
  RPC_URL: z.string().default(""),
  TOKEN_CONTRACT_ADDRESS: z.string().regex(/^0x[0-9a-fA-F]{40}$/).or(z.literal("")).default(""),
  LOCK_CONTRACT_ADDRESS: z.string().regex(/^0x[0-9a-fA-F]{40}$/).or(z.literal("")).default(""),
  PAYMENT_TOKEN_ADDRESS: z.string().regex(/^0x[0-9a-fA-F]{40}$/).or(z.literal("")).default(""),
  TREASURY_WALLET_ADDRESS: z.string().regex(/^0x[0-9a-fA-F]{40}$/).or(z.literal("")).default(""),
  CONFIRMATIONS_REQUIRED: z.coerce.number().int().min(1).max(100).default(5),
  REDIS_URL: z.string().default(""),
  // "lax" for same-site deployments; "none" (forces Secure) when frontend and API are on different domains.
  COOKIE_SAMESITE: z.enum(["lax", "strict", "none"]).default("lax"),
  COOKIE_AUTH_ENABLED: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),
  BRAND_NAME: z.string().default("Platform"),
  WITHDRAWAL_MIN_AMOUNT: z.string().regex(/^\d+(\.\d+)?$/).default("0.01"),
  WITHDRAWAL_MAX_AMOUNT: z.string().regex(/^\d+(\.\d+)?$/).default("1000000"),
  // Payout worker: signing stays disabled until secure custody is configured and approved.
  PAYOUT_SIGNER: z.enum(["disabled", "simulated"]).default("disabled"),
  ENABLE_WORKERS: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  SIMULATED_PAYMENTS: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  RESERVE_MAX_AGE_SECONDS: z.coerce.number().int().min(60).max(86400).default(900),
  EXPLORER_BASE_URL: z.string().default("https://testnet.bscscan.com"),
  // 7-level plan self-join stays closed until payment verification and legal review are approved.
  SEVEN_LEVEL_JOIN_ENABLED: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  ENABLE_CLEANUP_JOB: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  const missing = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
  console.error("❌ Missing or invalid environment variables:\n" + missing);
  process.exit(1);
}

export const config = { ...parsed.data, SUPABASE_STORAGE_URL: parsed.data.SUPABASE_URL.replace(/\/$/, "") + "/storage/v1" };
export default config;
