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
- Prices live in `lib/paystack.ts` and in the webhook. Change both together, then redeploy the function
- Migration order: `server_side_payment_validation.sql`, `server_side_credits.sql`, then `server_only_credit_changes.sql` once the app that charges on the server is live. After re-running any file, re-run the ones after it
- Credits: `charge_platform_call` and `refund_platform_call` are for the api/ routes only (`service_role`)

## Verification

- `npm run test:payments` and `npm run test:credits` (part of `test:tier1`, so CI runs them)
