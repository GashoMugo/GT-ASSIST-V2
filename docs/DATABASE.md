# GT Assistant Database & Architecture Guide (ULTRATHINK)

## 📑 Overview
This document is a comprehensive technical blueprint of the GT Assistant data layer. It covers the PostgreSQL schema, storage configuration, and the critical synchronization logic.

---

## 🏗️ Core Architecture: The Sync Logic

### 1. Persistence Tiers
| Data Type | Authenticated (Signed In) | Guest |
| :--- | :--- | :--- |
| **Sessions** | Supabase `chat_sessions` | LocalStorage |
| **Messages** | Supabase `messages` | LocalStorage |
| **Media** | Supabase `media_history` | *Not Persisted* |
| **Credits** | Supabase `users.credits` | *Not Shared* |

### 2. Security Model (Clerk JWT → Supabase RLS)
Authenticated reads/writes use Supabase Row Level Security (RLS) with policies based on the Clerk user id in the JWT `sub` claim.

Key implications:
- Guest mode never touches Supabase (local-only).
- Signed-in requests must include a valid Clerk JWT so Supabase can populate `request.jwt.claims`.
- Core credit operations are executed via guarded RPCs (not direct table writes).

### 2. The CASE Logic
The app uses a strict mapping between frontend `camelCase` and backend `snake_case`.

---

## 🗃️ Table Schemas (Technical Specs)

### 1. `users` (Context: Identity)
The `id` is the **Clerk User ID**.

| Column | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `id` | TEXT | (PK) | Sync with Clerk `user.id` |
| `email` | TEXT | NOT NULL | User primary email |
| `credits` | INTEGER | 10 | Permanent credit ledger (purchased) |
| `daily_credits` | INTEGER | 0 | Automated daily reset allowance |
| `subscription_tier` | TEXT | 'free' | enum: `free`, `basic`, `plus`, `pro` |
| `paystack_customer_code` | TEXT | NULL | Linked Paystack Customer ID |
| `last_credit_reset` | TIMESTAMP | NULL | Tracks last daily allowance refill |

### 2. `chat_sessions`
| Column | Type | Description |
| :--- | :--- | :--- |
| `id` | UUID | Primary Key |
| `user_id` | TEXT | Owner |
| `is_branch` | BOOLEAN | Branching support |
| `model` | TEXT | Session-specific model ID |

### 3. `messages`
Content matches `OpenAI` format with support for `<thought>` tags (Reasoning models).

### 4. `media_history`
Tracks generated artifacts (Images, Videos). RLS enforces user isolation.

---

## 🔧 Critical Functions (PostgreSQL RPCs)

### `deduct_user_credits`
**Logic**: Two-pool system. 
1. **JIT Reset**: Checks if daily credits need a reset (`last_credit_reset < TODAY`) before deducting.
2. **Pro Bypass**: If `tier='pro'`, returns success without deduction.
3. **Hierarchy**: Deducts from `daily_credits` first, then `credits` (permanent).
**Security**: Row-level locking to prevent double-spending.

### `sync_user_profile`
Creates or updates the `users` row for the currently signed-in Clerk user.

Security:
- Only allowed when `p_user_id` matches the JWT `sub` claim (or when called via `service_role`).

### `record_paystack_event`
Called only by the `paystack-webhook` function, after it has checked the signature, amount, currency and plan.

**Logic**: Records the event in `paystack_event_ledger` and grants the credits or plan in one transaction. Either both happen or neither does, so Paystack can safely resend an event.

**Returns**: `processed`, `ignored`, `rejected`, `duplicate`, or `unmatched` (no account fits yet; the webhook answers 500 and Paystack tries again).

### `end_lapsed_subscriptions`
**Logic**: Ends a cancelled subscription when its paid period is over, and any other subscription when no renewal has arrived 3 days after it. Runs from `sync_user_profile` and `reset_daily_credits_for_user`.

### `expire_user_subscription`
**Logic**: Reverts user to `free` tier and sets `daily_credits` to `0`. Purchased `credits` are kept.
**Safety**: Only affects users on a paid tier.

### `reset_daily_credits_for_user`
**Logic**: Refills `daily_credits` based on tier (Basic: 300, Plus: 500, Pro: 0).
**Note**: Pro gets 0 because they bypass deduction entirely.

---

## 📦 Storage Hierarchy
| Bucket | Access | Path Pattern |
| :--- | :--- | :--- |
| `media-assets` | Public | `${userId}/${sessionId}/${itemId}.${ext}` |
| `chat-audio` | Public | `${sessionId}/${itemId}.wav` |

---

## 💳 Paystack Idempotency Ledger
Every Paystack event is stored once in `paystack_event_ledger`, by `record_paystack_event`. The `status` column says what happened to it, and `note` says why a payment was not granted. To find payments that need a person:

```sql
SELECT paystack_event_id, created_at, status, note, user_id, amount_kes, reference
FROM paystack_event_ledger WHERE status IN ('rejected', 'unmatched') ORDER BY created_at DESC;
```

Every payment made from the app ends as `processed`, `rejected` or `unmatched`. `ignored` is for events that are not a purchase from the app, and for rows a person has closed.

`alert_refused_payments` runs every morning (`supabase/migrations/payment_alerts.sql`). It sends a Telegram message while there is a `rejected` row, or an `unmatched` row older than a day. On Mondays it always sends one, with the date of the last payment.
- **No message on a Monday:** the alerts have stopped. Look in `cron.job_run_details`, then run `SELECT alert_refused_payments(true);` and look in `net._http_response` for Telegram's answer.
- **The last payment is older than it should be:** events are not reaching the webhook, so the ledger cannot show them. Look at the failed webhook events in Paystack.

### Refused payments: what to do
The customer has paid and has nothing yet, so either grant the purchase or refund it. In the SQL below, `EVENT_ID` is the `paystack_event_id` from the alert, such as `charge.success:4099260516`.

**First, look at the payment.** Check in Paystack that it has not been refunded, and that nobody has already given the customer the purchase by hand (`credits_log`, `subscriptions`). If either is true, only close the row (last step of D).

```sql
SELECT note, amount_kes, user_id, payload->'data'->'plan' AS plan, payload->'data'->'metadata' AS bought,
  payload->'data'->'customer'->>'email' AS email
FROM paystack_event_ledger WHERE paystack_event_id = 'EVENT_ID';
```

| What you see | Go to |
| :--- | :--- |
| A `subscription.*` event | It holds no money. Deal with the customer's `charge.success` first, then only close this row (last step of D). Do not refund or disable anything for it |
| A payment for something other than this app | Only close the row (last step of D) |
| The customer paid the right price, but our price list is wrong or misses their plan or pack | A |
| `no user id on the payment`, and the amount is right for the pack | B |
| An existing subscriber was charged the older price of their plan | B |
| `unmatched`, a `charge.success` event | C |
| The customer paid too little, or anything else | D |

Never lower a price just to make a payment fit.

**A. Our price list is wrong**

1. Correct the price list in the webhook (and in `lib/paystack.ts` if the app sells it), then redeploy the webhook. Resending before this only gets the payment refused again.
2. Open the row again. Keep the `status = 'rejected'` check: without it, a payment that was already granted could be granted twice.

   ```sql
   UPDATE paystack_event_ledger SET status = 'unmatched'
   WHERE paystack_event_id = 'EVENT_ID' AND status = 'rejected';
   ```
3. Resend the event from Paystack. `TRANSACTION_ID` is the number in `EVENT_ID`, and `PAYSTACK_SECRET_KEY` is the live secret key. Run it with `?preview=true` on the end of the address first: it must count 1.

   ```bash
   curl -X POST https://api.paystack.co/integration/webhooks/events/resend-matching \
     -H "Authorization: Bearer $PAYSTACK_SECRET_KEY" -H "Content-Type: application/json" \
     -d '{"filters": {"event_type": "charge.success", "category_row_id": TRANSACTION_ID}}'
   ```
4. The row must now say `processed`. For a plan, there may also be an `unmatched` `subscription.create` row for the same customer. Close that row too.

**B. Grant it by hand**

Resending cannot help here, because the event stays the same. If `user_id` is empty, find the customer's user ID in Clerk by their verified email. `users.email` is not proof, because the browser sends it. Open the row with the `UPDATE` in A, then run one of these. It must return `processed`.

For a pack, take the credits and price from `lib/paystack.ts`. No result means the customer paid less than the price: go to D.

```sql
SELECT record_paystack_event(paystack_event_id, event_type, payload, 'credits', reference, amount_kes,
  p_user_id => 'USER_ID', p_credits => PACK_CREDITS)
FROM paystack_event_ledger WHERE paystack_event_id = 'EVENT_ID' AND amount_kes >= PACK_PRICE;
```

For a plan renewal, this shows what the customer has been paying. Use its `user_id`, `tier` and `price_amount` below. If it finds nothing, go to D.

```sql
SELECT user_id, tier, price_amount, status, current_period_end FROM subscriptions
WHERE paystack_customer_code = (SELECT payload->'data'->'customer'->>'customer_code'
  FROM paystack_event_ledger WHERE paystack_event_id = 'EVENT_ID');
```

```sql
SELECT record_paystack_event(paystack_event_id, event_type, payload, 'plan', reference, amount_kes,
  p_user_id => 'USER_ID', p_tier => 'PLAN_TIER', p_customer_code => payload->'data'->'customer'->>'customer_code')
FROM paystack_event_ledger WHERE paystack_event_id = 'EVENT_ID' AND amount_kes >= OLD_PRICE;
```

The next renewal will be refused too. To stop that, move everyone to the new price (below).

**C. No account fits**

Paystack stops resending after 72 hours. If `user_id` is filled in, resend the event as in A, step 3, once the customer has signed in to the app. If it is empty, use B; the `UPDATE` is not needed.

**D. Refund it and close the row**

Refund the charge in Paystack. If it was for a plan, also disable the customer's subscription there, or they are charged again next month. Then close the row, which stops the alert:

```sql
UPDATE paystack_event_ledger SET status = 'ignored', note = 'closed by hand: REASON'
WHERE paystack_event_id = 'EVENT_ID' AND status IN ('rejected', 'unmatched');
```

### Before changing a price
⚠️ **Check for existing subscribers first.** The webhook refuses a renewal that is below the listed price. The customer is still charged, and loses the plan 3 days later.

```sql
SELECT tier, price_amount, count(*) FROM subscriptions WHERE status = 'active' GROUP BY 1, 2;
```

- **To keep subscribers on the old price:** create a new plan in Paystack for the new price. Add its code to the webhook, leave the old code there at its old price, and redeploy. Then put the new code and price in `lib/paystack.ts`.
- **To move everyone to a higher price:** change the plan in Paystack with `update_existing_subscriptions: true`, which applies from each customer's next billing date. Then change the price in the webhook and in `lib/paystack.ts`. For a lower price, change the webhook first.
- **Never** raise the price of a plan with `update_existing_subscriptions: false`. Old and new subscribers would then share one plan code, and the webhook holds one price per code.

---
*Last Updated: January 3, 2026 | GT Assistant Engineering Audit*
