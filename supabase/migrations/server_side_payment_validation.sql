-- =====================================================
-- SERVER-SIDE PAYMENT VALIDATION
-- =====================================================
-- Run after enable_rls_and_secure_functions.sql and paystack_event_ledger.sql,
-- and before deploying the matching paystack-webhook function.
-- All or nothing, and safe to run more than once.
-- Run it again after re-running any earlier file, because those redefine some functions.
BEGIN;

-- -----------------------------------------------------
-- 1. Balances, plans and payment records are server-managed
-- -----------------------------------------------------
-- Sections 1 and 2 bring this folder in line with the hosted database.
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS paystack_customer_code TEXT;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS paystack_auth_code TEXT;

-- Accounts are created by sync_user_profile.
DROP POLICY IF EXISTS users_self_insert ON public.users;

ALTER TABLE public.paystack_event_ledger ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.paystack_event_ledger FROM anon, authenticated;

-- A charge must be a positive amount. Edits the installed function in place, so
-- nothing else in it changes.
DO $fix$
DECLARE
  f   regprocedure := 'public.deduct_user_credits(text,integer,text,text,uuid)'::regprocedure;
  def text := pg_get_functiondef(f);
  new text;
BEGIN
  IF def LIKE '%invalid amount%' THEN RETURN; END IF;
  new := regexp_replace(def, '\mBEGIN\M',
    E'BEGIN\n  IF p_amount IS NULL OR p_amount <= 0 THEN\n    RETURN QUERY SELECT false, 0, ''invalid amount''::text;\n    RETURN;\n  END IF;');
  IF new = def THEN RAISE EXCEPTION 'deduct_user_credits looks different from the repo version; nothing was changed'; END IF;
  EXECUTE new;
END
$fix$;

-- Marks one recent charge of the same amount as refunded and says how much goes back
-- to the daily and the permanent credits. NULL = nothing to refund.
CREATE OR REPLACE FUNCTION public.claim_refund(p_user_id text, p_amount integer)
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

-- The server can add any amount. Signed-in users get matched refunds only.
CREATE OR REPLACE FUNCTION public.add_user_credits(p_user_id text, p_amount integer, p_action text DEFAULT 'purchase'::text, p_purchase_id text DEFAULT NULL::text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = public, pg_temp
AS $function$
DECLARE
  v_claims text := nullif(current_setting('request.jwt.claims', true), '');
  v_trusted boolean := requesting_role() = 'service_role' OR v_claims IS NULL;
  v_new_balance integer;
  v_r jsonb;
BEGIN
  IF v_trusted THEN
    UPDATE users SET credits = credits + p_amount, updated_at = NOW()
    WHERE id = p_user_id
    RETURNING credits INTO v_new_balance;
    INSERT INTO credits_log (user_id, amount, action, remaining_balance, metadata)
    VALUES (p_user_id, p_amount, p_action, v_new_balance,
            CASE WHEN p_purchase_id IS NOT NULL THEN jsonb_build_object('purchase_id', p_purchase_id) ELSE '{}'::jsonb END);
    RETURN true;
  END IF;
  IF p_action IS DISTINCT FROM 'refund' OR p_user_id IS DISTINCT FROM requesting_sub() THEN
    RETURN false;
  END IF;
  v_r := claim_refund(p_user_id, p_amount);
  IF v_r IS NULL THEN
    RETURN false;
  END IF;
  UPDATE users
  SET daily_credits = coalesce(daily_credits, 0) + (v_r->>'daily')::int,
      credits = coalesce(credits, 0) + (v_r->>'perm')::int,
      updated_at = NOW()
  WHERE id = p_user_id;
  RETURN true;
EXCEPTION
  WHEN OTHERS THEN
    RETURN false;
END;
$function$;

-- Direct edits to a users row cannot change billing columns, except for a matched refund.
CREATE OR REPLACE FUNCTION public.protect_billing_columns()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path = public, pg_temp
AS $function$
DECLARE
  v_delta integer;
  v_r jsonb;
BEGIN
  IF current_user NOT IN ('anon', 'authenticated') THEN
    RETURN NEW;
  END IF;
  IF NEW.daily_credits IS NOT DISTINCT FROM OLD.daily_credits
     AND NEW.subscription_tier IS NOT DISTINCT FROM OLD.subscription_tier
     AND NEW.last_credit_reset IS NOT DISTINCT FROM OLD.last_credit_reset
     AND NEW.paystack_customer_code IS NOT DISTINCT FROM OLD.paystack_customer_code
     AND NEW.paystack_auth_code IS NOT DISTINCT FROM OLD.paystack_auth_code THEN
    v_delta := coalesce(NEW.credits, 0) - coalesce(OLD.credits, 0);
    IF v_delta = 0 THEN
      RETURN NEW;
    END IF;
    IF v_delta > 0 THEN
      v_r := claim_refund(OLD.id, v_delta);
      IF v_r IS NOT NULL THEN
        NEW.credits := coalesce(OLD.credits, 0) + (v_r->>'perm')::int;
        NEW.daily_credits := coalesce(OLD.daily_credits, 0) + (v_r->>'daily')::int;
        RETURN NEW;
      END IF;
    END IF;
  END IF;
  RAISE EXCEPTION 'forbidden: billing fields are server-managed';
END;
$function$;

DROP TRIGGER IF EXISTS protect_billing_columns ON public.users;
CREATE TRIGGER protect_billing_columns BEFORE UPDATE ON public.users
  FOR EACH ROW EXECUTE FUNCTION public.protect_billing_columns();

REVOKE ALL ON FUNCTION
  public.expire_user_subscription(text),
  public.reset_daily_credits(),
  public.reset_daily_credits_for_user(text)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.expire_user_subscription(text),
  public.reset_daily_credits(),
  public.reset_daily_credits_for_user(text)
TO service_role;

REVOKE ALL ON FUNCTION
  public.add_user_credits(text, integer, text, text),
  public.claim_refund(text, integer),
  public.deduct_user_credits(text, integer, text, text, uuid)
FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION
  public.add_user_credits(text, integer, text, text),
  public.claim_refund(text, integer),
  public.deduct_user_credits(text, integer, text, text, uuid)
TO authenticated, service_role;

-- Knowledge base: the knowledge_*_self_all policies are the ones in use.
DROP POLICY IF EXISTS "Allow all operations with anon key" ON public.knowledge_chunks;
DROP POLICY IF EXISTS "Allow all operations with anon key" ON public.knowledge_documents;

-- Storage: files are viewable by link, and uploads and changes need a signed-in owner.
-- media-assets paths start with the user id, chat-audio paths with the chat session id.
DROP POLICY IF EXISTS "Allow public upload to media-assets" ON storage.objects;
DROP POLICY IF EXISTS "Allow public update on media-assets" ON storage.objects;
DROP POLICY IF EXISTS "Allow public delete on media-assets" ON storage.objects;
DROP POLICY IF EXISTS "Allow public upload to chat-audio" ON storage.objects;
DROP POLICY IF EXISTS "Allow public update on chat-audio" ON storage.objects;
DROP POLICY IF EXISTS "Allow public delete on chat-audio" ON storage.objects;
DROP POLICY IF EXISTS media_assets_owner_insert ON storage.objects;
DROP POLICY IF EXISTS media_assets_owner_update ON storage.objects;
DROP POLICY IF EXISTS media_assets_owner_delete ON storage.objects;
DROP POLICY IF EXISTS chat_audio_auth_insert ON storage.objects;
DROP POLICY IF EXISTS chat_audio_owner_update ON storage.objects;
DROP POLICY IF EXISTS chat_audio_owner_delete ON storage.objects;

CREATE POLICY media_assets_owner_insert ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'media-assets' AND (storage.foldername(name))[1] = requesting_sub());
CREATE POLICY media_assets_owner_update ON storage.objects FOR UPDATE TO authenticated
  USING (bucket_id = 'media-assets' AND (storage.foldername(name))[1] = requesting_sub());
CREATE POLICY media_assets_owner_delete ON storage.objects FOR DELETE TO authenticated
  USING (bucket_id = 'media-assets' AND (storage.foldername(name))[1] = requesting_sub());
CREATE POLICY chat_audio_auth_insert ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'chat-audio');
CREATE POLICY chat_audio_owner_update ON storage.objects FOR UPDATE TO authenticated
  USING (bucket_id = 'chat-audio' AND EXISTS (
    SELECT 1 FROM public.chat_sessions s
    WHERE s.id::text = (storage.foldername(objects.name))[1] AND s.user_id = requesting_sub()));
CREATE POLICY chat_audio_owner_delete ON storage.objects FOR DELETE TO authenticated
  USING (bucket_id = 'chat-audio' AND EXISTS (
    SELECT 1 FROM public.chat_sessions s
    WHERE s.id::text = (storage.foldername(objects.name))[1] AND s.user_id = requesting_sub()));

-- -----------------------------------------------------
-- 2. credits_log accepts the actions the credit functions write
-- -----------------------------------------------------
-- Left alone when both are already allowed, so extra local values survive.
DO $fix$
DECLARE
  def text := (SELECT pg_get_constraintdef(oid) FROM pg_constraint
               WHERE conname = 'credits_log_action_check' AND conrelid = 'public.credits_log'::regclass);
BEGIN
  IF def LIKE '%daily_allowance_refill%' AND def LIKE '%subscription_expired%' THEN RETURN; END IF;
  ALTER TABLE public.credits_log DROP CONSTRAINT IF EXISTS credits_log_action_check;
  ALTER TABLE public.credits_log ADD CONSTRAINT credits_log_action_check CHECK (action IN (
    'chat', 'image', 'video', 'edit', 'purchase', 'daily_reset', 'refund',
    'daily_allowance_refill', 'subscription_expired'));
END
$fix$;

-- -----------------------------------------------------
-- 3. Columns
-- -----------------------------------------------------
-- status: processed | ignored | rejected (final), unmatched (Paystack will retry).
-- Rows written before this migration count as processed, so they are never paid twice.
ALTER TABLE public.paystack_event_ledger ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'processed';
ALTER TABLE public.paystack_event_ledger ADD COLUMN IF NOT EXISTS note TEXT;

-- Renewals and subscription events identify the customer, not our user.
ALTER TABLE public.subscriptions ADD COLUMN IF NOT EXISTS paystack_customer_code TEXT;
CREATE INDEX IF NOT EXISTS idx_subscriptions_paystack_customer
  ON public.subscriptions(paystack_customer_code);

UPDATE public.subscriptions s
SET paystack_customer_code = u.paystack_customer_code
FROM public.users u
WHERE u.id = s.user_id AND s.paystack_customer_code IS NULL AND u.paystack_customer_code IS NOT NULL;

-- Earlier rows may hold a payment reference here. NULL means "code not received yet".
UPDATE public.subscriptions
SET paystack_subscription_code = NULL
WHERE paystack_subscription_code NOT LIKE 'SUB\_%';

-- -----------------------------------------------------
-- 4. Plan helpers
-- -----------------------------------------------------
-- Pro is 0 because Pro bypasses deduction.
CREATE OR REPLACE FUNCTION public.plan_daily_credits(p_tier text)
RETURNS integer LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_tier WHEN 'basic' THEN 300 WHEN 'plus' THEN 500 ELSE 0 END;
$$;

-- Highest plan the user holds an active subscription for, or NULL.
CREATE OR REPLACE FUNCTION public.active_plan_tier(p_user_id text)
RETURNS text LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT tier FROM subscriptions
  WHERE user_id = p_user_id AND status = 'active'
  ORDER BY array_position(ARRAY['basic', 'plus', 'pro'], tier) DESC
  LIMIT 1;
$$;

-- Moves a user to the free plan now. Purchased credits are kept.
CREATE OR REPLACE FUNCTION public.expire_user_subscription(p_user_id text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_credits integer;
BEGIN
  UPDATE users
  SET subscription_tier = 'free', daily_credits = 0, updated_at = NOW()
  WHERE id = p_user_id AND subscription_tier <> 'free'
  RETURNING credits INTO v_credits;
  IF NOT FOUND THEN RETURN; END IF;

  INSERT INTO credits_log (user_id, amount, action, remaining_balance, metadata)
  VALUES (p_user_id, 0, 'subscription_expired', v_credits, '{"system_reset": true}'::jsonb);

  UPDATE subscriptions SET status = 'canceled', updated_at = NOW()
  WHERE user_id = p_user_id AND status = 'active';
END;
$$;

-- Ends subscriptions that are no longer paid for: cancelled ones as soon as the paid
-- period is over, others when no renewal has arrived 3 days after it (Paystack resends
-- events for up to 72 hours). Runs when the user signs in or spends credits, so no
-- scheduler is needed.
CREATE OR REPLACE FUNCTION public.end_lapsed_subscriptions(p_user_id text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_now  timestamp := now() AT TIME ZONE 'UTC';
  v_tier text;
BEGIN
  PERFORM 1 FROM users WHERE id = p_user_id FOR UPDATE;

  UPDATE subscriptions SET status = 'canceled', updated_at = NOW()
  WHERE user_id = p_user_id AND status = 'active'
    AND CASE WHEN cancel_at_period_end THEN COALESCE(current_period_end <= v_now, true)
             ELSE current_period_end <= v_now - interval '3 days' END;
  IF NOT FOUND THEN RETURN; END IF;

  v_tier := active_plan_tier(p_user_id);
  IF v_tier IS NULL THEN
    PERFORM expire_user_subscription(p_user_id);
  ELSE
    -- Another paid plan is still running.
    UPDATE users
    SET subscription_tier = v_tier, daily_credits = plan_daily_credits(v_tier),
        last_credit_reset = NOW(), updated_at = NOW()
    WHERE id = p_user_id AND subscription_tier <> v_tier;
  END IF;
END;
$$;

-- Same daily refill as before, after ending any lapsed plan.
CREATE OR REPLACE FUNCTION public.reset_daily_credits_for_user(p_user_id text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_tier       text;
  v_last_reset timestamp;
  v_amount     integer;
BEGIN
  PERFORM end_lapsed_subscriptions(p_user_id);

  SELECT subscription_tier, last_credit_reset INTO v_tier, v_last_reset
  FROM users WHERE id = p_user_id;

  IF v_tier IN ('basic', 'plus', 'pro') AND (v_last_reset IS NULL OR v_last_reset < CURRENT_DATE) THEN
    v_amount := plan_daily_credits(v_tier);

    UPDATE users SET daily_credits = v_amount, last_credit_reset = NOW() WHERE id = p_user_id;

    IF v_amount > 0 THEN
      INSERT INTO credits_log (user_id, amount, action, remaining_balance, metadata)
      SELECT id, 0, 'daily_allowance_refill', credits,
             jsonb_build_object('tier', v_tier, 'refill_amount', v_amount)
      FROM users WHERE id = p_user_id;
    END IF;

    RETURN v_amount;
  END IF;

  RETURN NULL;
END;
$$;

-- Same as before, plus ending any lapsed plan so the app shows the right one.
CREATE OR REPLACE FUNCTION public.sync_user_profile(p_user_id text, p_email text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF requesting_role() IS DISTINCT FROM 'service_role' AND p_user_id IS DISTINCT FROM requesting_sub() THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  INSERT INTO users (id, email)
  VALUES (p_user_id, p_email)
  ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, updated_at = NOW();

  PERFORM end_lapsed_subscriptions(p_user_id);
  RETURN true;
END;
$$;

-- -----------------------------------------------------
-- 5. record_paystack_event
-- -----------------------------------------------------
-- Records one Paystack event and applies it in the same transaction: either both
-- happen or neither does. The webhook has already checked the signature, amount,
-- currency and plan.
--
-- p_action: credits | plan | link_subscription | cancel_subscription | ignored | rejected
-- Returns:  processed | ignored | rejected | duplicate | unmatched
--   unmatched = no account or subscription fits yet. The event is kept and is tried
--   again when Paystack resends it.
CREATE OR REPLACE FUNCTION public.record_paystack_event(
  p_event_id          text,
  p_event_type        text,
  p_payload           jsonb,
  p_action            text,
  p_reference         text        DEFAULT NULL,
  p_amount_kes        numeric     DEFAULT NULL,
  p_user_id           text        DEFAULT NULL,
  p_credits           integer     DEFAULT NULL,
  p_tier              text        DEFAULT NULL,
  p_customer_code     text        DEFAULT NULL,
  p_subscription_code text        DEFAULT NULL,
  p_period_end        timestamptz DEFAULT NULL,
  p_note              text        DEFAULT NULL
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_now     timestamp := now() AT TIME ZONE 'UTC';
  v_status  text;
  v_user    text;
  v_sub     uuid;
  v_balance integer;
  v_tier    text;
BEGIN
  INSERT INTO paystack_event_ledger
    (paystack_event_id, event_type, reference, user_id, amount_kes, payload, status)
  VALUES (p_event_id, p_event_type, p_reference, p_user_id, p_amount_kes, p_payload, 'unmatched')
  ON CONFLICT (paystack_event_id) DO NOTHING;

  -- The row lock makes a second delivery of the same event wait for the first.
  SELECT status INTO v_status FROM paystack_event_ledger
  WHERE paystack_event_id = p_event_id FOR UPDATE;
  IF v_status <> 'unmatched' THEN RETURN 'duplicate'; END IF;

  -- One event at a time per customer, so two subscriptions cannot be mixed up.
  PERFORM pg_advisory_xact_lock(hashtext(p_customer_code));

  IF p_action = 'credits' THEN
    IF p_credits IS NULL OR p_credits <= 0 THEN RAISE EXCEPTION 'invalid credit amount'; END IF;

    UPDATE users SET credits = COALESCE(credits, 0) + p_credits, updated_at = NOW()
    WHERE id = p_user_id
    RETURNING id, credits INTO v_user, v_balance;

    IF v_user IS NOT NULL THEN
      INSERT INTO credits_log (user_id, amount, action, remaining_balance, metadata)
      VALUES (v_user, p_credits, 'purchase', v_balance, jsonb_build_object('purchase_id', p_reference));
      v_status := 'processed';
    END IF;

  ELSIF p_action = 'plan' THEN
    IF p_tier IS NULL OR p_tier NOT IN ('basic', 'plus', 'pro') THEN RAISE EXCEPTION 'invalid plan'; END IF;

    SELECT id INTO v_user FROM users WHERE id = p_user_id;
    IF v_user IS NULL THEN
      -- Renewals may not carry our user id: use the customer's existing subscription.
      SELECT user_id INTO v_user FROM subscriptions
      WHERE paystack_customer_code = p_customer_code AND tier = p_tier
      ORDER BY (status = 'active') DESC, created_at DESC LIMIT 1;
    END IF;

    IF v_user IS NOT NULL THEN
      PERFORM end_lapsed_subscriptions(v_user); -- also locks the user's row

      -- A charge near or after the end of the paid period is a renewal. An earlier one
      -- is a separate subscription. (Paystack bills on the 28th for sign-ups on the
      -- 29th-31st, so a renewal can come a few days early.)
      SELECT id INTO v_sub FROM subscriptions
      WHERE user_id = v_user AND tier = p_tier AND status = 'active'
        AND NOT COALESCE(cancel_at_period_end, false)
        AND paystack_customer_code IS NOT DISTINCT FROM p_customer_code
        AND (current_period_end IS NULL OR current_period_end <= v_now + interval '5 days')
      ORDER BY current_period_end NULLS FIRST LIMIT 1;

      IF v_sub IS NOT NULL THEN
        UPDATE subscriptions
        SET current_period_start = v_now,
            current_period_end = GREATEST(current_period_end, v_now) + interval '1 month',
            price_amount = p_amount_kes, updated_at = NOW()
        WHERE id = v_sub;
      ELSE
        INSERT INTO subscriptions
          (user_id, tier, status, price_amount, currency, interval,
           current_period_start, current_period_end, paystack_customer_code)
        VALUES (v_user, p_tier, 'active', p_amount_kes, 'KES', 'monthly',
                v_now, v_now + interval '1 month', p_customer_code);
      END IF;

      v_tier := active_plan_tier(v_user);
      UPDATE users
      SET subscription_tier = v_tier, daily_credits = plan_daily_credits(v_tier),
          last_credit_reset = NOW(), updated_at = NOW(),
          paystack_customer_code = COALESCE(p_customer_code, paystack_customer_code)
      WHERE id = v_user;
      v_status := 'processed';
    END IF;

  ELSIF p_action IN ('link_subscription', 'cancel_subscription') THEN
    IF p_subscription_code IS NULL THEN RAISE EXCEPTION 'missing subscription code'; END IF;

    SELECT id, user_id INTO v_sub, v_user FROM subscriptions
    WHERE paystack_subscription_code = p_subscription_code;
    IF v_sub IS NULL THEN
      -- First event with this code: attach it to the paid subscription waiting for one.
      SELECT id, user_id INTO v_sub, v_user FROM subscriptions
      WHERE paystack_customer_code = p_customer_code AND paystack_subscription_code IS NULL
        AND status = 'active' AND (p_tier IS NULL OR tier = p_tier)
      ORDER BY created_at LIMIT 1;

      IF v_sub IS NOT NULL THEN
        PERFORM 1 FROM users WHERE id = v_user FOR UPDATE;
        UPDATE subscriptions
        SET paystack_subscription_code = p_subscription_code,
            current_period_end = CASE
              WHEN p_action = 'link_subscription' AND p_period_end AT TIME ZONE 'UTC' > v_now
              THEN p_period_end AT TIME ZONE 'UTC' ELSE current_period_end END,
            updated_at = NOW()
        WHERE id = v_sub;
      END IF;
    END IF;

    IF v_sub IS NOT NULL THEN
      IF p_action = 'cancel_subscription' THEN
        PERFORM 1 FROM users WHERE id = v_user FOR UPDATE;
        UPDATE subscriptions SET cancel_at_period_end = true, updated_at = NOW() WHERE id = v_sub;
        PERFORM end_lapsed_subscriptions(v_user);
      END IF;
      v_status := 'processed';
    ELSIF p_tier IS NULL THEN
      v_status := 'ignored';
    END IF;

  ELSIF p_action IN ('ignored', 'rejected') THEN
    v_status := p_action;

  ELSE
    RAISE EXCEPTION 'unknown action %', p_action;
  END IF;

  UPDATE paystack_event_ledger
  SET status = v_status, note = p_note, user_id = COALESCE(v_user, user_id)
  WHERE paystack_event_id = p_event_id;

  RETURN v_status;
END;
$$;

REVOKE ALL ON FUNCTION
  public.plan_daily_credits(text),
  public.active_plan_tier(text),
  public.end_lapsed_subscriptions(text),
  public.record_paystack_event(text, text, jsonb, text, text, numeric, text, integer, text, text, text, timestamptz, text)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.record_paystack_event(text, text, jsonb, text, text, numeric, text, integer, text, text, text, timestamptz, text)
TO service_role;

-- Make the new function visible to the API straight away.
NOTIFY pgrst, 'reload schema';

COMMIT;
