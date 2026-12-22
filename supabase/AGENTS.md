# DOX -- supabase

**Supabase backend configuration**

## Ownership

- functions/ -- Edge Functions (Paystack webhook)
- migrations/ -- Database migrations

## Local Contracts

- Database: PostgreSQL via Supabase
- Edge functions: Deno/TypeScript
- Functions deployed via Supabase CLI with `--no-verify-jwt` (Paystack sends no JWT)
- Payments: `functions/paystack-webhook` checks the signature, amount, currency and plan; `record_paystack_event` records the event and grants in one transaction. Nothing else grants purchases
- A payment that is not granted is recorded as `rejected` or `unmatched`, never dropped. `migrations/payment_alerts.sql` (run after `server_side_payment_validation.sql`) sends a daily Telegram alert about them. The bot token and chat ID live in Supabase Vault, never in the repo
- Prices live in `lib/paystack.ts` and in the webhook. Change both together, then redeploy the function
- Run `migrations/server_side_payment_validation.sql` last, before deploying the webhook, and again after re-running any earlier file

## Verification

- `npm run test:payments` (part of `test:tier1`, so CI runs it)
