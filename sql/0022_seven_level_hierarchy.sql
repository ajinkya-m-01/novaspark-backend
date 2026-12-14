-- 0022_seven_level_hierarchy.sql
-- Additive, idempotent 7-level, 2-wide non-financial team hierarchy & business-rule review tables.
-- Preserves existing 5-tier membership_tiers & membership_history without data loss.
-- Does NOT enable recruitment-funded payouts, automatic fee recycling, or automatic paid upgrades.

BEGIN;

-- 1. Seven-level structural definitions (non-financial tracking)
CREATE TABLE IF NOT EXISTS public.seven_level_definitions (
  level smallint PRIMARY KEY CHECK (level BETWEEN 1 AND 7),
  name text NOT NULL,
  max_members integer NOT NULL CHECK (max_members = (2 ^ level)::integer),
  proposed_fee_usd numeric(18, 2) NOT NULL DEFAULT 0,
  compensation_enabled boolean NOT NULL DEFAULT false,
  rule_version text NOT NULL DEFAULT 'pdf-2026-12-13',
  review_status text NOT NULL DEFAULT 'blocked_pending_legal_and_math_review',
  notes text,
  created_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.seven_level_definitions (level, name, max_members, proposed_fee_usd, compensation_enabled, notes)
VALUES
  (1, 'Level 1', 2,   25.00,   false, '2-wide direct tier; non-financial team tracking only'),
  (2, 'Level 2', 4,   20.00,   false, '4-member depth tier; financial rules blocked'),
  (3, 'Level 3', 8,   35.00,   false, '8-member depth tier; financial rules blocked'),
  (4, 'Level 4', 16,  70.00,   false, '16-member depth tier; financial rules blocked'),
  (5, 'Level 5', 32,  300.00,  false, '32-member depth tier; financial rules blocked'),
  (6, 'Level 6', 64,  1500.00, false, '64-member depth tier; PDF $96k/$97k mismatch unresolved'),
  (7, 'Level 7', 128, 6000.00, false, '128-member depth tier; financial rules blocked')
ON CONFLICT (level) DO NOTHING;

ALTER TABLE public.seven_level_definitions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Anyone can read seven_level_definitions" ON public.seven_level_definitions;
CREATE POLICY "Anyone can read seven_level_definitions" ON public.seven_level_definitions
  FOR SELECT USING (true);
REVOKE INSERT, UPDATE, DELETE ON public.seven_level_definitions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.seven_level_definitions TO anon, authenticated;
GRANT ALL ON public.seven_level_definitions TO service_role;

-- 2. Versioned business-rule discrepancy tracker (Section 6 review items)
CREATE TABLE IF NOT EXISTS public.seven_level_rule_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_version text NOT NULL DEFAULT 'pdf-2026-12-13',
  issue_key text NOT NULL UNIQUE,
  title text NOT NULL,
  description text NOT NULL,
  status text NOT NULL DEFAULT 'blocked' CHECK (status IN ('open', 'under_review', 'resolved', 'blocked')),
  resolution_notes text,
  reviewed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.seven_level_rule_reviews (rule_version, issue_key, title, description, status)
VALUES
  ('pdf-2026-12-13', 'level_6_allocation_mismatch', 'Level 6 collects $96,000 but allocates $97,000', 'Upgrade ($6,000) + Donation ($1,000) + Income ($90,000) = $97,000 against $96,000 collected (64 x $1,500).', 'blocked'),
  ('pdf-2026-12-13', 'level_4_donation_inconsistency', 'Level 4 donation per-person calculation inconsistency', 'Notes state $1.85 per person, whereas $20 / 16 = $1.25.', 'blocked'),
  ('pdf-2026-12-13', 'level_7_rounding_inconsistency', 'Level 7 per-person rounding inconsistency', 'Notes show 532 and 5,468, whereas exact figures are $531.25 and $5,468.75.', 'blocked'),
  ('pdf-2026-12-13', 'coin_units_and_valuation', 'Coin units and USD valuation undefined', 'Coin numbers (2, 4, 6, 8, 100, 420, 1,400) do not specify whether they are token units or USD values, and Level 1 deducts coin from $50 while Levels 2-7 add it on top.', 'blocked'),
  ('pdf-2026-12-13', 'coin_allocation_funding_source', 'Coin allocation funding source undefined', 'No verified treasury/mint-free funding pool is defined for coin rewards.', 'blocked'),
  ('pdf-2026-12-13', 'coin_locking_after_level_4', 'Coin-locking rule changes after Level 4', 'Levels 1-4 lock 50% of income; Levels 5-7 drop to 12.5%, 3.33%, and 1.00% without a confirmed cap rule.', 'blocked'),
  ('pdf-2026-12-13', 'simple_vs_compounded_growth', 'Simple vs compounded daily coin growth unresolved', '0.10% daily growth yields 36.5% simple vs ~44.03% compounded annually with no verified yield source.', 'blocked'),
  ('pdf-2026-12-13', 'donation_beneficiaries', 'Donation beneficiaries unspecified in PDF', 'Notes allocate $69,138 total to donations without naming legal recipients.', 'blocked'),
  ('pdf-2026-12-13', 'unclear_rule_5', 'Rule 5 crossed out and unclear', 'Handwritten Rule 5 is partially crossed out (only "automatic" is legible).', 'blocked'),
  ('pdf-2026-12-13', 'upgrade_funding_source', 'Upgrade funding source ambiguity', 'Assumes recycled collected fees ($7,925) rather than fresh member deposits ($25 initial); changes sustainability math if member-funded.', 'blocked'),
  ('pdf-2026-12-13', 'financial_sustainability_and_legal_compliance', 'Financial sustainability & legal compliance blocker', 'Recruitment-funded payouts require ~31,963 joiners per full top income and implicate India Prize Chits and Money Circulation Schemes (Banning) Act, 1978.', 'blocked')
ON CONFLICT (issue_key) DO NOTHING;

ALTER TABLE public.seven_level_rule_reviews ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Staff can read seven_level_rule_reviews" ON public.seven_level_rule_reviews;
CREATE POLICY "Staff can read seven_level_rule_reviews" ON public.seven_level_rule_reviews
  FOR SELECT USING (
    EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND (is_admin = true OR role IN ('admin', 'moderator')))
  );
REVOKE INSERT, UPDATE, DELETE ON public.seven_level_rule_reviews FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.seven_level_rule_reviews TO authenticated;
GRANT ALL ON public.seven_level_rule_reviews TO service_role;

-- 3. Seven-level, two-wide non-financial team hierarchy nodes
CREATE TABLE IF NOT EXISTS public.team_hierarchy_nodes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  root_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  member_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  parent_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  level smallint NOT NULL CHECK (level BETWEEN 1 AND 7),
  position_index smallint NOT NULL CHECK (position_index IN (1, 2)),
  relationship_type text NOT NULL DEFAULT 'direct' CHECK (relationship_type IN ('direct', 'indirect')),
  created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_team_no_self_root CHECK (root_user_id <> member_user_id),
  CONSTRAINT chk_team_no_self_parent CHECK (parent_user_id IS NULL OR parent_user_id <> member_user_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_team_hierarchy_root_member
  ON public.team_hierarchy_nodes (root_user_id, member_user_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_team_hierarchy_parent_slot
  ON public.team_hierarchy_nodes (root_user_id, COALESCE(parent_user_id, root_user_id), position_index);

CREATE INDEX IF NOT EXISTS idx_team_hierarchy_root_level_created
  ON public.team_hierarchy_nodes (root_user_id, level, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_team_hierarchy_member
  ON public.team_hierarchy_nodes (member_user_id);

ALTER TABLE public.team_hierarchy_nodes ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can view own team hierarchy" ON public.team_hierarchy_nodes;
CREATE POLICY "Users can view own team hierarchy" ON public.team_hierarchy_nodes
  FOR SELECT USING (auth.uid() = root_user_id);
REVOKE INSERT, UPDATE, DELETE ON public.team_hierarchy_nodes FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.team_hierarchy_nodes TO authenticated;
GRANT ALL ON public.team_hierarchy_nodes TO service_role;

-- 4. Atomic placement RPC with cycle, duplicate, 2-wide slot, and 254-capacity enforcement
CREATE OR REPLACE FUNCTION public.place_team_hierarchy_node(
  p_root_user_id uuid,
  p_member_user_id uuid,
  p_parent_user_id uuid DEFAULT NULL,
  p_actor_id uuid DEFAULT NULL
)
RETURNS public.team_hierarchy_nodes
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_parent_id uuid;
  v_parent_node public.team_hierarchy_nodes%ROWTYPE;
  v_level smallint;
  v_max_at_level integer;
  v_count_at_level integer;
  v_total_count integer;
  v_slot smallint;
  v_rel_type text;
  v_cursor uuid;
  v_hops integer := 0;
  v_inserted public.team_hierarchy_nodes%ROWTYPE;
BEGIN
  IF p_root_user_id IS NULL OR p_member_user_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_INPUT: root_user_id and member_user_id are required' USING ERRCODE = '22023';
  END IF;

  IF p_root_user_id = p_member_user_id THEN
    RAISE EXCEPTION 'SELF_REFERRAL_NOT_ALLOWED' USING ERRCODE = 'P0001';
  END IF;

  -- Lock root profile row to serialize concurrent placements into this tree
  PERFORM 1 FROM public.profiles WHERE id = p_root_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ROOT_USER_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  PERFORM 1 FROM public.profiles WHERE id = p_member_user_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'MEMBER_USER_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.team_hierarchy_nodes
    WHERE root_user_id = p_root_user_id AND member_user_id = p_member_user_id
  ) THEN
    RAISE EXCEPTION 'DUPLICATE_TEAM_MEMBER' USING ERRCODE = '23505';
  END IF;

  -- Prevent circular relationship: root cannot already be a descendant of member
  IF EXISTS (
    SELECT 1 FROM public.team_hierarchy_nodes
    WHERE root_user_id = p_member_user_id AND member_user_id = p_root_user_id
  ) THEN
    RAISE EXCEPTION 'CIRCULAR_HIERARCHY_NOT_ALLOWED' USING ERRCODE = 'P0001';
  END IF;

  v_parent_id := COALESCE(p_parent_user_id, p_root_user_id);
  IF v_parent_id = p_member_user_id THEN
    RAISE EXCEPTION 'CIRCULAR_HIERARCHY_NOT_ALLOWED' USING ERRCODE = 'P0001';
  END IF;

  IF v_parent_id = p_root_user_id THEN
    v_level := 1;
    v_rel_type := 'direct';
  ELSE
    SELECT * INTO v_parent_node
    FROM public.team_hierarchy_nodes
    WHERE root_user_id = p_root_user_id AND member_user_id = v_parent_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'PARENT_NOT_IN_TREE' USING ERRCODE = 'P0002';
    END IF;

    IF v_parent_node.level >= 7 THEN
      RAISE EXCEPTION 'MAX_DEPTH_EXCEEDED' USING ERRCODE = 'P0001';
    END IF;

    -- Walk up parent chain to guarantee no cycle exists
    v_cursor := v_parent_node.parent_user_id;
    WHILE v_cursor IS NOT NULL AND v_cursor <> p_root_user_id LOOP
      v_hops := v_hops + 1;
      IF v_cursor = p_member_user_id OR v_hops > 10 THEN
        RAISE EXCEPTION 'CIRCULAR_HIERARCHY_NOT_ALLOWED' USING ERRCODE = 'P0001';
      END IF;
      SELECT parent_user_id INTO v_cursor
      FROM public.team_hierarchy_nodes
      WHERE root_user_id = p_root_user_id AND member_user_id = v_cursor;
    END LOOP;

    v_level := v_parent_node.level + 1;
    v_rel_type := 'indirect';
  END IF;

  -- Enforce 2-wide slot under parent
  IF NOT EXISTS (
    SELECT 1 FROM public.team_hierarchy_nodes
    WHERE root_user_id = p_root_user_id
      AND COALESCE(parent_user_id, root_user_id) = v_parent_id
      AND position_index = 1
  ) THEN
    v_slot := 1;
  ELSIF NOT EXISTS (
    SELECT 1 FROM public.team_hierarchy_nodes
    WHERE root_user_id = p_root_user_id
      AND COALESCE(parent_user_id, root_user_id) = v_parent_id
      AND position_index = 2
  ) THEN
    v_slot := 2;
  ELSE
    RAISE EXCEPTION 'PARENT_CAPACITY_FULL' USING ERRCODE = 'P0001';
  END IF;

  -- Enforce level capacity (2^level) and total tree capacity (254)
  v_max_at_level := (2 ^ v_level)::integer;
  SELECT count(*)::integer INTO v_count_at_level
  FROM public.team_hierarchy_nodes
  WHERE root_user_id = p_root_user_id AND level = v_level;

  IF v_count_at_level >= v_max_at_level THEN
    RAISE EXCEPTION 'LEVEL_CAPACITY_FULL' USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*)::integer INTO v_total_count
  FROM public.team_hierarchy_nodes
  WHERE root_user_id = p_root_user_id;

  IF v_total_count >= 254 THEN
    RAISE EXCEPTION 'TREE_CAPACITY_FULL' USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.team_hierarchy_nodes (
    root_user_id, member_user_id, parent_user_id, level, position_index, relationship_type, created_by
  )
  VALUES (
    p_root_user_id, p_member_user_id, v_parent_id, v_level, v_slot, v_rel_type, COALESCE(p_actor_id, p_root_user_id)
  )
  RETURNING * INTO v_inserted;

  INSERT INTO public.audit_logs (user_id, action, details)
  VALUES (
    COALESCE(p_actor_id, p_root_user_id),
    'team_hierarchy.place_member',
    jsonb_build_object(
      'root_user_id', p_root_user_id,
      'member_user_id', p_member_user_id,
      'parent_user_id', v_parent_id,
      'level', v_level,
      'position_index', v_slot
    )
  );

  RETURN v_inserted;
END;
$$;

REVOKE ALL ON FUNCTION public.place_team_hierarchy_node(uuid, uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.place_team_hierarchy_node(uuid, uuid, uuid, uuid)
  TO service_role;

COMMIT;
