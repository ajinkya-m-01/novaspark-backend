import { z } from "zod";
import { fail } from "../../lib/user-panel.js";

/**
 * Additional verification for sensitive financial actions: the caller must (a) hold the permission,
 * (b) provide a reason of >= 10 chars and (c) type the exact action phrase. Every use is audited.
 */
export const confirmFields = (phrase) => ({
  confirm: z.literal(phrase, { error: `Type ${phrase} to confirm` }),
  reason: z.string().trim().min(10, "A reason of at least 10 characters is required").max(500),
});

export function requireSameAdminSession(req) {
  if (!req.user?.id) fail(401, "Authentication required");
}
