// @ts-ignore
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
// @ts-ignore
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.7.1";
// @ts-ignore
import { crypto } from "https://deno.land/std@0.177.0/crypto/mod.ts";

declare const Deno: {
  env: {
    get: (key: string) => string | undefined;
  };
};

// Server-side price list in KES. Must match lib/paystack.ts (scripts/payment_webhook_smoke.mjs
// checks it). Everything stays in this one file because it can be deployed by pasting it
// into the Supabase dashboard.
const CREDIT_PACKS = new Map([
  ["credits_50", { credits: 50, price: 100 }],
  ["credits_150", { credits: 150, price: 200 }],
  ["credits_500", { credits: 500, price: 500 }],
]);
const PLANS = new Map([
  ["PLN_x6kcyeqtmwqbeca", { tier: "basic", price: 1000 }],
  ["PLN_qc1j9mcx0vv3hbf", { tier: "plus", price: 2000 }],
  ["PLN_krcucsvyw6hucdo", { tier: "pro", price: 3000 }],
]);

type Decision = {
  p_action: "credits" | "plan" | "link_subscription" | "cancel_subscription" | "ignored" | "rejected";
  p_user_id?: string;
  p_credits?: number;
  p_tier?: string;
  p_period_end?: string;
  p_note?: string;
};

const readMetadata = (raw: any): any => {
  if (typeof raw !== "string") return raw ?? {};
  try {
    return JSON.parse(raw) ?? {};
  } catch {
    return {};
  }
};

const readDate = (raw: any): string | undefined => {
  const date = new Date(raw ?? NaN);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
};

/** Works out what a signed event is worth. Never touches the database. */
function decide(type: string, data: any): Decision {
  // The plan comes from Paystack's own field. Metadata is set by the browser.
  const planCode = typeof data.plan === "string" ? data.plan : data.plan?.plan_code;
  const plan = PLANS.get(planCode);

  if (type === "charge.success") {
    const metadata = readMetadata(data.metadata);
    const p_user_id = typeof metadata.userId === "string" ? metadata.userId : undefined;
    const paid = (price: number) => data.currency === "KES" && Number.isInteger(data.amount) && data.amount >= price * 100;
    const wrongPayment = { p_action: "rejected" as const, p_user_id, p_note: "amount or currency does not match the price list" };

    // One payment buys one thing, so a plan charge never also adds a credit pack.
    if (planCode) {
      if (!plan) return { p_action: "rejected", p_user_id, p_note: "plan is not on the price list" };
      return paid(plan.price) ? { p_action: "plan", p_user_id, p_tier: plan.tier } : wrongPayment;
    }
    if (metadata.type === "payment") {
      if (!p_user_id) return { p_action: "rejected", p_note: "no user id on the payment" };
      const pack = CREDIT_PACKS.get(metadata.packageId);
      if (!pack) return { p_action: "rejected", p_user_id, p_note: "unknown credit pack" };
      return paid(pack.price) ? { p_action: "credits", p_user_id, p_credits: pack.credits } : wrongPayment;
    }
    if (metadata.type === "subscription") return { p_action: "rejected", p_user_id, p_note: "no Paystack plan on the charge" };
    if (metadata.userId || metadata.packageId || metadata.planId) return { p_action: "rejected", p_user_id, p_note: "does not say what was bought" };
    return { p_action: "ignored", p_note: "not a purchase from this app" };
  }

  if (type === "subscription.create" || type === "subscription.disable" || type === "subscription.not_renew") {
    if (!data.subscription_code || (planCode && !plan)) return { p_action: "ignored", p_note: "not one of our plans" };
    return type === "subscription.create"
      ? { p_action: "link_subscription", p_tier: plan?.tier, p_period_end: readDate(data.next_payment_date) }
      : { p_action: "cancel_subscription", p_tier: plan?.tier };
  }

  return { p_action: "ignored" };
}

console.log("Paystack Webhook Function Loaded - Server-side validation v3");

serve(async (req) => {
  try {
    if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

    const secret = Deno.env.get("PAYSTACK_SECRET_KEY")?.trim();
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

    if (!secret) return new Response("Secret Error", { status: 500 });
    const signature = req.headers.get("x-paystack-signature");
    if (!signature) return new Response("No signature", { status: 400 });

    const body = await req.text();

    // 1. SIGNATURE VERIFICATION
    const encoder = new TextEncoder();
    const keyData = encoder.encode(secret);
    const key = await crypto.subtle.importKey("raw", keyData, { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
    const signatureBytes = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
    const computedHex = Array.from(new Uint8Array(signatureBytes)).map(b => b.toString(16).padStart(2, '0')).join('');

    if (computedHex.toLowerCase() !== signature.toLowerCase()) {
      console.error("Signature Mismatch");
      return new Response("Invalid signature", { status: 401 });
    }

    const event = JSON.parse(body);
    const data = event?.data ?? {};
    const rawEventId = data.id ?? data.subscription_code ?? data.reference ?? data.invoice_code ?? null;

    // Events such as Paystack's "ping" carry nothing to record.
    if (rawEventId === null) return new Response("ACK - Nothing to do", { status: 200 });

    // 2. VALIDATE, THEN RECORD AND GRANT IN ONE DATABASE TRANSACTION
    const decision = decide(event.event, data);
    const supabase = createClient(supabaseUrl!, supabaseServiceKey!);
    const { data: outcome, error } = await supabase.rpc("record_paystack_event", {
      p_event_id: `${event.event}:${String(rawEventId)}`,
      p_event_type: event.event,
      p_payload: event,
      p_reference: data.reference ?? null,
      p_amount_kes: data.currency === "KES" && typeof data.amount === "number" ? data.amount / 100 : null,
      p_customer_code: data.customer?.customer_code ?? null,
      p_subscription_code: data.subscription_code ?? null,
      ...decision,
    });

    // Anything but 200 makes Paystack send the event again (for up to 72 hours).
    if (error) {
      console.error(`Database error on ${event.event} ${rawEventId}: ${error.message}`);
      return new Response("Database error", { status: 500 });
    }
    if (outcome === "duplicate") return new Response("ACK - Duplicate", { status: 200 });
    if (outcome === "rejected") {
      console.error(`Payment not granted, ${event.event} ${rawEventId}: ${decision.p_note}`);
      return new Response("ACK - Not granted", { status: 200 });
    }
    if (outcome !== "processed" && outcome !== "ignored") {
      console.error(`No matching account yet for ${event.event} ${rawEventId}`);
      return new Response("No matching account yet", { status: 500 });
    }

    return new Response(JSON.stringify({ success: true }), { status: 200 });
  } catch (err) {
    console.error("Fatal:", err.message);
    return new Response("Webhook error", { status: 500 });
  }
});
