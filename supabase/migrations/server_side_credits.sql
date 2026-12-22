-- =====================================================
-- SERVER-SIDE CREDITS
-- =====================================================
-- Lets the api/ routes charge a user before a provider call and refund that exact
-- charge if the call fails.
-- Run after server_side_payment_validation.sql and before deploying the matching app.
-- All or nothing, and safe to run more than once.
-- Run it again after re-running any earlier file, because those redefine some functions.
BEGIN;

-- Provider calls made with GashoTech's keys, per user and UTC day.
CREATE TABLE IF NOT EXISTS public.platform_calls_daily (
  user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  day     DATE NOT NULL,
  calls   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);
ALTER TABLE public.platform_calls_daily ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.platform_calls_daily FROM PUBLIC, anon, authenticated;

-- Same as before, plus p_charge_id: refund that charge and no other.
-- Dropped first because a new parameter would otherwise create a second function.
DROP FUNCTION IF EXISTS public.claim_refund(text, integer);
CREATE OR REPLACE FUNCTION public.claim_refund(p_user_id text, p_amount integer, p_charge_id uuid DEFAULT NULL)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = public, pg_temp
AS $function$
DECLARE
  v_claims text := nullif(current_setting('request.jwt.claims', true), '');
  v_trusted boolean := requesting_role() = 'service_role' OR v_claims IS NULL;
  v_id uuid;
  v_meta jsonb;
  v_daily integer;
  v_perm integer;
BEGIN
  IF NOT v_trusted AND p_user_id IS DISTINCT FROM requesting_sub() THEN
    RETURN NULL;
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RETURN NULL;
  END IF;
  SELECT id, metadata INTO v_id, v_meta
  FROM credits_log
  WHERE user_id = p_user_id
    AND amount = -p_amount
    AND action <> 'refund'
    AND (p_charge_id IS NULL OR id = p_charge_id)
    AND created_at > (now() AT TIME ZONE 'UTC') - interval '15 minutes'
    AND NOT (coalesce(metadata, '{}'::jsonb) ? 'refunded_at')
  ORDER BY created_at DESC
  LIMIT 1
  FOR UPDATE SKIP LOCKED;
  IF v_id IS NULL THEN
    RETURN NULL;
  END IF;
  v_daily := LEAST(p_amount, GREATEST(0, coalesce((v_meta->>'daily_used')::int, 0)));
  v_perm  := p_amount - v_daily;
  UPDATE credits_log
  SET metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('refunded_at', now())
  WHERE id = v_id;
  INSERT INTO credits_log (user_id, amount, action, remaining_balance, metadata)
  SELECT p_user_id, p_amount, 'refund', coalesce(u.credits, 0) + v_perm,
         jsonb_build_object('refund_of', v_id, 'daily_used', v_daily, 'perm_used', v_perm)
  FROM users u WHERE u.id = p_user_id;
  RETURN jsonb_build_object('log_id', v_id, 'daily', v_daily, 'perm', v_perm);
END;
$function$;

-- Charges one provider call. Called by the api/ routes before the call is made.
--
-- p_charge_id:  chosen by the server, and becomes the credits_log id.
-- p_amount:     0 = free, but the user must still have credits left.
-- p_covered_by: an earlier chat charge. One message can need several calls (search, then
--               the answer), so a chat charge covers 6 more calls within 10 minutes.
-- Returns: charged | covered | insufficient | daily_limit | no_account
CREATE OR REPLACE FUNCTION public.charge_platform_call(
  p_user_id     text,
  p_charge_id   uuid,
  p_action      text,
  p_amount      integer,
  p_model       text,
  p_daily_limit integer,
  p_covered_by  uuid DEFAULT NULL
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_today  date := (now() AT TIME ZONE 'UTC')::date;
  v_result text := 'charged';
  v_ok     boolean;
  v_note   text;
BEGIN
  IF p_amount IS NULL OR p_amount < 0 THEN RAISE EXCEPTION 'invalid amount'; END IF;

  -- One call at a time per user, so neither the balance nor the daily count can be raced.
  PERFORM 1 FROM users WHERE id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'no_account'; END IF;

  IF (SELECT calls FROM platform_calls_daily WHERE user_id = p_user_id AND day = v_today) >= p_daily_limit THEN
    RETURN 'daily_limit';
  END IF;

  IF p_amount = 0 THEN
    PERFORM reset_daily_credits_for_user(p_user_id);
    PERFORM 1 FROM users
    WHERE id = p_user_id
      AND (subscription_tier = 'pro' OR COALESCE(credits, 0) + COALESCE(daily_credits, 0) > 0);
    IF NOT FOUND THEN RETURN 'insufficient'; END IF;
  ELSE
    IF p_covered_by IS NOT NULL AND p_action = 'chat' THEN
      UPDATE credits_log
      SET metadata = COALESCE(metadata, '{}'::jsonb)
        || jsonb_build_object('covered_calls', COALESCE((metadata->>'covered_calls')::int, 0) + 1)
      WHERE id = p_covered_by AND user_id = p_user_id AND action = 'chat' AND amount < 0
        AND created_at > (now() AT TIME ZONE 'UTC') - interval '10 minutes'
        AND NOT (COALESCE(metadata, '{}'::jsonb) ? 'refunded_at')
        AND COALESCE((metadata->>'covered_calls')::int, 0) < 6;
      IF FOUND THEN v_result := 'covered'; END IF;
    END IF;

    IF v_result = 'charged' THEN
      SELECT success, message INTO v_ok, v_note
      FROM deduct_user_credits(p_user_id, p_amount, p_action, p_model);
      IF NOT v_ok THEN
        IF v_note LIKE 'Insufficient credits%' THEN RETURN 'insufficient'; END IF;
        RAISE EXCEPTION 'charge refused: %', v_note;
      END IF;
      -- The row this transaction just wrote. Pro is not charged and has none.
      UPDATE credits_log SET id = p_charge_id
      WHERE user_id = p_user_id AND action = p_action AND amount = -p_amount
        AND xmin = pg_current_xact_id()::xid;
    END IF;
  END IF;

  INSERT INTO platform_calls_daily AS d (user_id, day, calls) VALUES (p_user_id, v_today, 1)
  ON CONFLICT (user_id, day) DO UPDATE SET calls = d.calls + 1;
  RETURN v_result;
END;
$$;

-- Refunds one charge to the credits it came from. False when there is nothing left to refund.
-- When a charge covered more calls, the earlier ones did deliver. Those refunds are limited to
-- 10 per user and UTC day.
CREATE OR REPLACE FUNCTION public.refund_platform_call(p_user_id text, p_charge_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_amount  integer;
  v_covered boolean;
  v_refund  jsonb;
BEGIN
  -- Same lock order as charge_platform_call.
  PERFORM 1 FROM users WHERE id = p_user_id FOR UPDATE;
  SELECT -amount, COALESCE(metadata, '{}'::jsonb) ? 'covered_calls' INTO v_amount, v_covered
  FROM credits_log WHERE id = p_charge_id AND user_id = p_user_id;
  IF v_covered AND 10 <= (
    SELECT count(*) FROM credits_log
    WHERE user_id = p_user_id AND created_at >= (now() AT TIME ZONE 'UTC')::date
      AND metadata ? 'covered_calls' AND metadata ? 'refunded_at'
  ) THEN RETURN false; END IF;
  v_refund := claim_refund(p_user_id, v_amount, p_charge_id);
  IF v_refund IS NULL THEN RETURN false; END IF;

  UPDATE users
  SET daily_credits = COALESCE(daily_credits, 0) + (v_refund->>'daily')::int,
      credits = COALESCE(credits, 0) + (v_refund->>'perm')::int,
      updated_at = NOW()
  WHERE id = p_user_id;
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_refund(text, integer, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.claim_refund(text, integer, uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION
  public.charge_platform_call(text, uuid, text, integer, text, integer, uuid),
  public.refund_platform_call(text, uuid)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.charge_platform_call(text, uuid, text, integer, text, integer, uuid),
  public.refund_platform_call(text, uuid)
TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
