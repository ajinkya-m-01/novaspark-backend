import { Router } from "express";
import { z } from "zod";
import { supabase } from "../../supabase.js";
import { adminLimiter, parseFieldErrors, recordAdminAudit, requirePermission, validateUuidParam } from "./_helpers.js";

const router = Router();
const limiter = adminLimiter(60);

const createRoundSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    price_usd: z.coerce.number().positive(),
    hard_cap: z.coerce.number().positive(),
    min_per_wallet: z.coerce.number().nonnegative(),
    max_per_wallet: z.coerce.number().positive(),
    start_time: z.string().datetime({ offset: true }),
    end_time: z.string().datetime({ offset: true }),
  })
  .refine((v) => v.min_per_wallet < v.max_per_wallet, {
    message: "min_per_wallet must be less than max_per_wallet",
    path: ["min_per_wallet"],
  })
  .refine((v) => new Date(v.end_time) > new Date(v.start_time), {
    message: "end_time must be after start_time",
    path: ["end_time"],
  });

const updateRoundSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  price_usd: z.coerce.number().positive().optional(),
  hard_cap: z.coerce.number().positive().optional(),
  min_per_wallet: z.coerce.number().nonnegative().optional(),
  max_per_wallet: z.coerce.number().positive().optional(),
  start_time: z.string().datetime({ offset: true }).optional(),
  end_time: z.string().datetime({ offset: true }).optional(),
});

const updateStatusSchema = z.object({
  status: z.enum(["active", "paused", "ended"]),
});

// ─── GET /api/admin/presale/rounds ───────────────────────────────────────────
router.get("/rounds", limiter, requirePermission("presale:read"), async (_req, res) => {
  try {
    const { data: rounds, error } = await supabase
      .from("presale_rounds")
      .select("*")
      .order("round_number", { ascending: true });

    if (error) {
      return res.status(500).json({ error: "Failed to fetch presale rounds" });
    }

    return res.json({ ok: true, rounds: rounds ?? [] });
  } catch (err) {
    console.error("Admin presale rounds error:", err);
    return res.status(500).json({ error: "Failed to fetch presale rounds" });
  }
});

function mapPresaleRpcError(error, res, fallbackMsg) {
  const msg = error?.message || "";
  if (msg.includes("NOT_FOUND")) return res.status(404).json({ error: "Presale round not found" });
  if (msg.includes("ACTIVE_ROUND_EXISTS")) return res.status(409).json({ error: "Another presale round is already active" });
  if (
    msg.includes("INVALID_PRESALE_STATUS") ||
    msg.includes("INVALID_PRESALE_AMOUNTS") ||
    msg.includes("INVALID_PRESALE_WINDOW") ||
    msg.includes("INVALID_WALLET_LIMITS")
  ) {
    return res.status(400).json({ error: msg });
  }
  console.error(fallbackMsg, msg);
  return res.status(500).json({ error: fallbackMsg });
}

// ─── POST /api/admin/presale/rounds ──────────────────────────────────────────
router.post("/rounds", limiter, requirePermission("presale:write"), async (req, res) => {
  const result = createRoundSchema.safeParse(req.body);
  if (!result.success) {
    return res.status(400).json({ error: "Invalid input", fields: parseFieldErrors(result.error) });
  }

  try {
    const { count } = await supabase.from("presale_rounds").select("id", { count: "exact", head: true });
    const { data: round, error } = await supabase.rpc("admin_upsert_presale_round", {
      p_admin_id: req.user.id,
      p_round_id: null,
      p_payload: { ...result.data, round_number: (count ?? 0) + 1, status: "upcoming" },
    });

    if (error) {
      return mapPresaleRpcError(error, res, "Failed to create presale round");
    }

    return res.status(201).json({ ok: true, round });
  } catch (err) {
    console.error("Admin create presale round error:", err);
    return res.status(500).json({ error: "Failed to create presale round" });
  }
});

// ─── PATCH /api/admin/presale/rounds/:id ─────────────────────────────────────
router.patch("/rounds/:id", limiter, requirePermission("presale:write"), validateUuidParam("id"), async (req, res) => {
  const result = updateRoundSchema.safeParse(req.body);
  if (!result.success) {
    return res.status(400).json({ error: "Invalid input", fields: parseFieldErrors(result.error) });
  }

  const roundId = req.params.id;

  try {
    const { data: current } = await supabase.from("presale_rounds").select("*").eq("id", roundId).maybeSingle();
    if (!current) {
      return res.status(404).json({ error: "Presale round not found" });
    }
    if (current.status === "ended") {
      return res.status(400).json({ error: "Cannot edit a round that has ended" });
    }

    const { data: round, error } = await supabase.rpc("admin_upsert_presale_round", {
      p_admin_id: req.user.id,
      p_round_id: roundId,
      p_payload: {
        round_number: current.round_number,
        name: result.data.name ?? current.name,
        price_usd: result.data.price_usd ?? current.price_usd,
        hard_cap: result.data.hard_cap ?? current.hard_cap,
        min_per_wallet: result.data.min_per_wallet ?? current.min_per_wallet,
        max_per_wallet: result.data.max_per_wallet ?? current.max_per_wallet,
        start_time: result.data.start_time ?? current.start_time,
        end_time: result.data.end_time ?? current.end_time,
        status: current.status,
      },
    });

    if (error) {
      return mapPresaleRpcError(error, res, "Failed to update presale round");
    }

    return res.json({ ok: true, round });
  } catch (err) {
    console.error("Admin update presale round error:", err);
    return res.status(500).json({ error: "Failed to update presale round" });
  }
});

// ─── PATCH /api/admin/presale/rounds/:id/status ──────────────────────────────
router.patch("/rounds/:id/status", limiter, requirePermission("presale:write"), validateUuidParam("id"), async (req, res) => {
  const result = updateStatusSchema.safeParse(req.body);
  if (!result.success) {
    return res.status(400).json({ error: "Invalid input", fields: parseFieldErrors(result.error) });
  }

  const { status } = result.data;
  const roundId = req.params.id;

  try {
    const { data: current } = await supabase.from("presale_rounds").select("*").eq("id", roundId).maybeSingle();
    if (!current) {
      return res.status(404).json({ error: "Presale round not found" });
    }

    if (status === "active") {
      await supabase.from("presale_rounds").update({ status: "paused" }).eq("status", "active").neq("id", roundId);
    }

    const { data: round, error } = await supabase.rpc("admin_upsert_presale_round", {
      p_admin_id: req.user.id,
      p_round_id: roundId,
      p_payload: {
        round_number: current.round_number,
        name: current.name,
        price_usd: current.price_usd,
        hard_cap: current.hard_cap,
        min_per_wallet: current.min_per_wallet,
        max_per_wallet: current.max_per_wallet,
        start_time: current.start_time,
        end_time: current.end_time,
        status,
      },
    });

    if (error) {
      return mapPresaleRpcError(error, res, "Failed to update round status");
    }

    return res.json({ ok: true, round });
  } catch (err) {
    console.error("Admin presale status error:", err);
    return res.status(500).json({ error: "Failed to update round status" });
  }
});

export default router;
