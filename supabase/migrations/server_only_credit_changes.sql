-- =====================================================
-- ONLY THE SERVER CHANGES CREDITS
-- =====================================================
-- Run after server_side_credits.sql AND after the matching app is live: the previous app
-- still charged and refunded from the browser, and stops working once this has run.
-- Safe to run more than once. Run it again after re-running any earlier file.
-- To undo it, run server_side_payment_validation.sql and then server_side_credits.sql.
BEGIN;

REVOKE ALL ON FUNCTION
  public.add_user_credits(text, integer, text, text),
  public.claim_refund(text, integer, uuid),
  public.deduct_user_credits(text, integer, text, text, uuid)
FROM PUBLIC, anon, authenticated;

-- Direct edits to a users row can no longer change any billing column.
CREATE OR REPLACE FUNCTION public.protect_billing_columns()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path = public, pg_temp
AS $function$
BEGIN
  IF current_user IN ('anon', 'authenticated')
     AND (NEW.credits, NEW.daily_credits, NEW.subscription_tier, NEW.last_credit_reset,
          NEW.paystack_customer_code, NEW.paystack_auth_code)
       IS DISTINCT FROM
         (OLD.credits, OLD.daily_credits, OLD.subscription_tier, OLD.last_credit_reset,
          OLD.paystack_customer_code, OLD.paystack_auth_code) THEN
    RAISE EXCEPTION 'forbidden: billing fields are server-managed';
  END IF;
  RETURN NEW;
END;
$function$;

COMMIT;
