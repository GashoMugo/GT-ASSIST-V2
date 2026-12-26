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

### Who changes a balance
Only the server. The `api/` routes charge before a provider call and refund it if it fails, and the Paystack webhook adds purchases. The browser only reads the balance.

### `charge_platform_call`
Called by the `api/` routes (`service_role`) before each call made with GashoTech's keys. A user's own key is not charged.

**Logic**: Locks the user's row, checks the daily cap, then charges through `deduct_user_credits`. The charge ID is the `credits_log` ID.
- **One charge per message**: a chat charge covers up to 6 more chat or search calls by the same user within 10 minutes.
- **Free calls** (text to speech, transcription, embeddings) cost 0, but the user must have credits left.
- **Daily cap**: `platform_calls_daily` counts every call per user and UTC day, for all plans. The limit is `DAILY_CALL_LIMIT` in the three `api/` files.

**Returns**: `charged`, `covered`, `insufficient`, `daily_limit`, or `no_account`.

### `refund_platform_call`
Refunds one charge by its ID, once, within 15 minutes, to the pool it came from. Uses `claim_refund`, which marks the charge `refunded_at` and logs a `refund` row with `refund_of`. When a charge covered more calls and a later one fails, it is refunded too, at most 3 times per user in 24 hours, because the earlier calls did deliver.

**Not refunded**: pressing Stop, or losing the connection, can cost 1 credit (2 for an upscale), even before anything arrived. Vercel tells the `api/` routes about a disconnect only when `supportsCancellation` is set in `vercel.json`, and it is not. Cancelled images and videos stay charged either way, because the provider is still paid.

To find charges a user should have got back, look in the Vercel logs for `was not refunded`. The line has the charge ID.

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
SELECT created_at, status, note, user_id, amount_kes, reference
FROM paystack_event_ledger WHERE status IN ('rejected', 'unmatched') ORDER BY created_at DESC;
```

---
*Last Updated: January 3, 2026 | GT Assistant Engineering Audit*
