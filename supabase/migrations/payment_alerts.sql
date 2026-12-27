-- =====================================================
-- PAYMENT ALERTS
-- =====================================================
-- Every morning, sends a Telegram message if a payment needs a person.
-- Run after server_side_payment_validation.sql. Safe to run more than once.
-- Setup: docs/PAYSTACK_SETUP_GUIDE.md, section 6. The bot token and chat ID are kept in
-- Supabase Vault, never in this file.
BEGIN;

CREATE EXTENSION IF NOT EXISTS pg_cron WITH SCHEMA pg_catalog;
CREATE EXTENSION IF NOT EXISTS pg_net WITH SCHEMA extensions;

-- Returns how many payments need a person. With p_always, sends a message even when
-- there are none, to show that alerts still arrive.
CREATE OR REPLACE FUNCTION public.alert_refused_payments(p_always boolean DEFAULT false)
RETURNS integer LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  v_token text := (SELECT btrim(decrypted_secret, E' \t\r\n') FROM vault.decrypted_secrets WHERE name = 'telegram_bot_token');
  v_chat  text := (SELECT btrim(decrypted_secret, E' \t\r\n') FROM vault.decrypted_secrets WHERE name = 'telegram_chat_id');
  v_count integer;
  v_list  text;
BEGIN
  IF v_token IS NULL OR v_chat IS NULL THEN
    RAISE EXCEPTION 'telegram_bot_token or telegram_chat_id is missing from Vault';
  END IF;

  -- An unmatched event is still being resent by Paystack, so give it a day.
  -- The 10 largest are listed, which keeps the message inside Telegram's limit.
  SELECT count(*), string_agg(line, E'\n' ORDER BY n) FILTER (WHERE n <= 10)
  INTO v_count, v_list
  FROM (
    SELECT row_number() OVER (ORDER BY amount_kes DESC NULLS LAST, created_at) AS n,
           format('- %s, %s, %s: %s', to_char(created_at, 'DD Mon'),
                  COALESCE('KES ' || amount_kes, 'no KES amount'),
                  paystack_event_id,
                  COALESCE(note, 'no matching account')) AS line
    FROM paystack_event_ledger
    WHERE status = 'rejected'
       OR (status = 'unmatched' AND created_at < (now() AT TIME ZONE 'UTC') - interval '1 day')
  ) waiting;

  IF v_count > 0 OR p_always THEN
    PERFORM net.http_post(
      url := 'https://api.telegram.org/bot' || v_token || '/sendMessage',
      body := jsonb_build_object('chat_id', v_chat, 'text', CASE
        WHEN v_count = 0 THEN 'GT Assist: no payments need a person. Last payment: ' || COALESCE(
          (SELECT to_char(max(created_at), 'DD Mon YYYY') FROM paystack_event_ledger WHERE event_type = 'charge.success'), 'none yet')
        ELSE format(E'GT Assist: payments that need a person: %s\n%s%s\n\nWhat to do: docs/DATABASE.md, "Refused payments"',
                    v_count, v_list, CASE WHEN v_count > 10 THEN format(E'\n...and %s more', v_count - 10) END)
      END),
      timeout_milliseconds := 10000);
  END IF;
  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.alert_refused_payments(boolean) FROM PUBLIC, anon, authenticated, service_role;

-- 08:00 in Nairobi. Repeats daily until each payment is dealt with. On Mondays it always
-- sends, so a week without any message means the alerts themselves have stopped.
SELECT cron.schedule('refused-payment-alerts', '0 5 * * *',
  'SELECT public.alert_refused_payments(extract(isodow FROM now()) = 1)');

COMMIT;
