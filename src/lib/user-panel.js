import { z } from 'zod';
import rateLimit from 'express-rate-limit';
export const empty = z.object({}).strict();
export const idParams = z.object({ id: z.string().uuid() });
export const pagination = { page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100).default(10) };
export const userLimiter = (limit, windowMs) => rateLimit({ windowMs, limit, keyGenerator: req => req.user.id, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests. Please try again later.' } });
export function validate(schema, value) {
  const result = schema.safeParse(value);
  if (!result.success) throw Object.assign(new Error('Invalid input'), { status: 400, fields: Object.fromEntries(result.error.issues.map(i => [i.path.join('.'), i.message])) });
  return result.data;
}
export function fail(status, message) { throw Object.assign(new Error(message), { status }); }
export function checked(result) {
  if (result.error) {
    const messages = {
      KYC_DUPLICATE: [409, 'KYC already submitted'],
      KYC_RESET: [409, 'Only rejected or resubmit submissions can be reset'],
      OPEN_TICKET_LIMIT: [429, 'Too many open tickets'],
      TICKET_CLOSED: [409, 'This ticket is closed'],
      TICKET_STATE: [409, 'Ticket is not open'],
      NOT_FOUND: [404, 'Not found'],
      KYC_REQUIRED: [403, 'KYC verification required before withdrawal'],
      WITHDRAWAL_PENDING: [409, 'You already have a pending withdrawal request'],
      WITHDRAWAL_STATE: [409, 'Only pending withdrawals can be cancelled'],
      INSUFFICIENT_BALANCE: [400, 'Insufficient available balance'],
      INVALID_AMOUNT: [400, 'Withdrawal amount is outside allowed limits'],
      INVALID_WALLET: [400, 'Invalid wallet address'],
      INVALID_TX_HASH: [400, 'Invalid transaction hash'],
      DUPLICATE_TX_HASH: [409, 'Transaction hash has already been used'],
      INVALID_STATUS_TRANSITION: [409, 'Withdrawal status cannot be changed'],
      WITHDRAWALS_PAUSED: [503, 'Withdrawals are temporarily paused by administrator'],
      TRANSFERS_PAUSED: [503, 'Transfers are temporarily paused by administrator'],
      PRESALE_SUSPENDED: [503, 'Presale is temporarily suspended'],
      PRESALE_NOT_CONFIGURED: [503, 'Presale is not yet open: pricing, allocation, compliance and payment configuration are pending approval'],
      ACCOUNT_NOT_ACTIVE: [403, 'Account is not active'],
      RESTRICTED_COUNTRY: [403, 'Purchases are not available in your region'],
      WALLET_NOT_LINKED: [400, 'Wallet is not linked to your account'],
      ROUND_NOT_FOUND: [404, 'Presale round not found'],
      ROUND_NOT_ACTIVE: [409, 'Presale round is not currently active'],
      BELOW_MINIMUM: [400, 'Amount is below the round minimum'],
      ABOVE_MAXIMUM: [400, 'Amount exceeds the per-wallet maximum for this round'],
      INSUFFICIENT_SUPPLY: [409, 'Not enough tokens remain in this round'],
      INVALID_PURCHASE_STATE: [409, 'Purchase is not in a valid state for this action'],
      PURCHASE_EXPIRED: [409, 'Purchase payment window has expired'],
      SIMULATION_DISABLED: [403, 'Simulated payments are disabled'],
      PAYMENT_AMOUNT_MISMATCH: [400, 'Verified payment is lower than the amount due'],
      IDEMPOTENCY_KEY_REQUIRED: [400, 'Idempotency-Key header is required (8-128 chars)'],
      ALLOCATION_EXCEEDS_MAX_SUPPLY: [409, 'Allocation would exceed the fixed maximum supply'],
      ALLOCATION_NOT_APPROVED: [409, 'Allocation must be approved first'],
      ALLOCATION_LOCKED_BY_VESTING: [409, 'Allocation is locked by active vesting schedules'],
      APPROVAL_REFERENCE_REQUIRED: [400, 'An approval reference is required'],
      VESTING_EXCEEDS_ALLOCATION: [409, 'Vesting schedules would exceed the approved allocation'],
      VESTING_NOT_ACTIVE: [409, 'Vesting schedule is not active'],
      EXCEEDS_CLAIMABLE: [409, 'Amount exceeds the currently claimable vested balance'],
      SECOND_APPROVAL_REQUIRED: [409, 'A second, different administrator must approve this withdrawal'],
      SECOND_APPROVER_MUST_DIFFER: [409, 'The second approver must differ from the first reviewer'],
      NOT_REDEEMABLE: [409, 'Balance is not redeemable'],
      JOB_NOT_OWNED: [409, 'Job lease is not held by this worker'],
    };
    const match = messages[result.error.message]
      ?? (String(result.error.message).startsWith('UNBACKED_') ? [409, 'Payout blocked: funds are not independently verified as fully backed'] : undefined);
    if (match) fail(...match);
    if (result.error.code === '23505') fail(409, 'Request already exists');
    throw result.error;
  }
  return result;
}
export const route = fn => async (req, res, next) => { try { await fn(req, res); } catch (error) { next(error); } };

export async function getUserBalance(supabase, userId) {
  const { data, error } = await supabase.rpc('user_balance', { uid: userId });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : data;
  if (!row || typeof row !== 'object') return { available: '0', held: '0' };
  return {
    available: String(row.available ?? '0'),
    held: String(row.held ?? '0'),
  };
}
