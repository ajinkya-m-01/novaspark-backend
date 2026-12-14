import { Router } from "express";
import { z } from "zod";
import { supabase } from "../../supabase.js";
import { MAX_LIMIT, adminLimiter, parseFieldErrors, recordAdminAudit, requirePermission, validateUuidParam } from "./_helpers.js";

const router = Router();
router.use(adminLimiter(60));

const querySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(20),
});

router.get("/", requirePermission("users:read"), async (req, res) => {
  const parsed = querySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid query parameters" });
  }
  const { page, limit } = parsed.data;
  const offset = (page - 1) * limit;

  try {
    const [{ data: referrals, count, error }, { count: totalUsers }] = await Promise.all([
      supabase
        .from("profiles")
        .select("id, unique_user_id, display_name, email, referral_code, sponsor_id, referred_by, kyc_status, status, created_at", { count: "exact" })
        .not("sponsor_id", "is", null)
        .order("created_at", { ascending: false })
        .range(offset, offset + limit - 1),
      supabase.from("profiles").select("id", { count: "exact", head: true }),
    ]);

    if (error) {
      return res.status(500).json({ error: "Failed to load referral monitoring data" });
    }

    const total = count ?? 0;
    return res.json({
      ok: true,
      summary: {
        totalUsers: totalUsers ?? 0,
        attributedReferrals: total,
        depthSupported: 7,
        maxMatrixWidth: 2,
        maxTreeCapacity: 254,
        multiLevelCompensationEnabled: false,
      },
      referrals: referrals ?? [],
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  } catch (err) {
    console.error("Admin referrals error:", err);
    return res.status(500).json({ error: "Server error" });
  }
});

const hierarchyQuerySchema = z.object({
  root_user_id: z.string().uuid().optional(),
  level: z.coerce.number().int().min(1).max(7).optional(),
  relationship_type: z.enum(["direct", "indirect"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(25),
});

router.get("/hierarchy", requirePermission("users:read"), async (req, res) => {
  const parsed = hierarchyQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid query parameters", fields: parseFieldErrors(parsed.error) });
  }
  const { root_user_id, level, relationship_type, page, limit } = parsed.data;
  const offset = (page - 1) * limit;

  try {
    let query = supabase
      .from("team_hierarchy_nodes")
      .select("*", { count: "exact" })
      .order("level", { ascending: true })
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);

    if (root_user_id) query = query.eq("root_user_id", root_user_id);
    if (level) query = query.eq("level", level);
    if (relationship_type) query = query.eq("relationship_type", relationship_type);

    const { data, count, error } = await query;
    if (error) {
      return res.status(500).json({ error: "Failed to fetch team hierarchy" });
    }
    const total = count ?? 0;
    return res.json({
      ok: true,
      nodes: data ?? [],
      financialEntitlementsEnabled: false,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  } catch (err) {
    console.error("Admin hierarchy error:", err);
    return res.status(500).json({ error: "Server error" });
  }
});

const placeNodeSchema = z.object({
  rootUserId: z.string().uuid(),
  memberUserId: z.string().uuid(),
  parentUserId: z.string().uuid().optional(),
}).strict();

router.post("/hierarchy/place", requirePermission("users:write"), async (req, res) => {
  const parsed = placeNodeSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid placement payload", fields: parseFieldErrors(parsed.error) });
  }
  const { rootUserId, memberUserId, parentUserId } = parsed.data;

  try {
    const { data: node, error } = await supabase.rpc("place_team_hierarchy_node", {
      p_root_user_id: rootUserId,
      p_member_user_id: memberUserId,
      p_parent_user_id: parentUserId ?? null,
      p_actor_id: req.user.id,
    });

    if (error) {
      const msg = error.message ?? "";
      if (error.code === "P0002") return res.status(404).json({ error: msg });
      if (error.code === "23505" || /DUPLICATE/i.test(msg)) {
        return res.status(409).json({ error: "Member is already placed in this team hierarchy" });
      }
      if (/SELF_REFERRAL|CIRCULAR|CAPACITY_FULL|MAX_DEPTH/i.test(msg)) {
        return res.status(400).json({ error: msg });
      }
      return res.status(500).json({ error: "Failed to place team member" });
    }

    await recordAdminAudit(req.user.id, "team_hierarchy_place", {
      targetUserId: memberUserId,
      metadata: { root_user_id: rootUserId, parent_user_id: parentUserId ?? rootUserId, level: node?.level },
    });

    return res.status(201).json({ ok: true, node });
  } catch (err) {
    console.error("Admin hierarchy place error:", err);
    return res.status(500).json({ error: "Server error" });
  }
});

export default router;
