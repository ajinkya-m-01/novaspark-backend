import { Router } from "express";
import { supabase } from "../supabase.js";

const router = Router();

router.get("/roadmap", async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("roadmap")
      .select("*")
      .order("sort_order", { ascending: true });

    if (error) {
      console.error("Error loading roadmap from Supabase:", error);
      return res.status(500).json({ error: "Could not load content" });
    }

    return res.json(data);
  } catch (err) {
    console.error("Unexpected error in /api/roadmap:", err);
    return res.status(500).json({ error: "Could not load content" });
  }
});

router.get("/team", async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("team")
      .select("*")
      .order("sort_order", { ascending: true });

    if (error) {
      console.error("Error loading team from Supabase:", error);
      return res.status(500).json({ error: "Could not load content" });
    }

    return res.json(data);
  } catch (err) {
    console.error("Unexpected error in /api/team:", err);
    return res.status(500).json({ error: "Could not load content" });
  }
});

// Public: the presale round that is live right now, or { round: null } when there is none.
router.get("/presale/active", async (_req, res) => {
  try {
    const now = new Date().toISOString();
    const { data, error } = await supabase
      .from("presale_rounds")
      .select("name, round_number, price_usd, hard_cap, sold, min_per_wallet, start_time, end_time")
      .eq("status", "active")
      .lte("start_time", now)
      .gt("end_time", now)
      .order("start_time", { ascending: false })
      .limit(1);

    if (error) {
      console.error("Error loading active presale round:", error);
      return res.status(500).json({ error: "Could not load presale" });
    }
    return res.json({ round: data?.[0] ?? null });
  } catch (err) {
    console.error("Unexpected error in /api/presale/active:", err);
    return res.status(500).json({ error: "Could not load presale" });
  }
});

// Public: active staking lock periods with their APY (reward_rate_bps / 100).
router.get("/staking/config", async (_req, res) => {
  try {
    const { data, error } = await supabase
      .from("staking_config")
      .select("lock_days, reward_rate_bps")
      .eq("is_active", true)
      .order("lock_days", { ascending: true });

    if (error) {
      console.error("Error loading staking config:", error);
      return res.status(500).json({ error: "Could not load staking config" });
    }
    const options = (data ?? []).map((row) => ({
      lock_days: Number(row.lock_days),
      apy_percent: Number(row.reward_rate_bps) / 100,
    }));
    return res.json({ options });
  } catch (err) {
    console.error("Unexpected error in /api/staking/config:", err);
    return res.status(500).json({ error: "Could not load staking config" });
  }
});

export default router;
