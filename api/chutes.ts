/**
 * Server-side Chutes proxy (Vercel serverless function).
 *
 * SECURITY CONTRACT: the Chutes API key NEVER reaches the browser. All Chutes
 * calls from the client go through this route; the Authorization header is
 * injected here from the server-side environment variable CHUTES_API_KEY (the
 * public VITE_ variant was removed in the 2026-10-07 key-leak sweep — Vite
 * inlines VITE_* into the client bundle; never reintroduce a VITE_ secret).
 *
 * - POST { targetUrl, body, userKey?, chargeId? } -> forwards a JSON POST to targetUrl.
 * - targetUrl must be one of the endpoints in CHUTES_CALLS, and upstream
 *   redirects are not followed (keeps the injected Authorization on those hosts).
 * - userKey is an optional BYOK key; when absent the platform key is used.
 * - Credits: a call on the platform key is charged here before it is sent, at the
 *   price in CHUTES_CALLS, and refunded here if it fails. A BYOK call is not charged.
 * - The upstream response (status, content-type, body) is passed through. Chat is
 *   streamed; everything else is sent once it is complete.
 * - Guards: Clerk session auth + browser-Origin allowlist + per-IP rate
 *   limiting + request-body size cap (all inlined in this file).
 * - Every locally generated error response carries `X-Proxy-Error: 1` so the
 *   client knows it is the proxy speaking (no point retrying) rather than a
 *   retryable upstream failure.
 *
 * HANDLER SIGNATURE: Vercel requires named method exports (`export function
 * POST(request: Request)`) or `export default { fetch() {} }` for the web
 * standard — a plain default-exported function is never invoked and the
 * function 504s. Verified against https://vercel.com/docs/functions/runtimes/node-js
 */

import { verifyToken } from '@clerk/backend';

// 60s is deploy-safe on every Vercel plan (Hobby cap). Raise to 300 on Pro if
// long media generations need more headroom, and TIME_LIMIT_MS with it.
export const config = { maxDuration: 60, supportsResponseStreaming: true };

/** Stop and refund before the platform kills the function at `maxDuration`. */
const TIME_LIMIT_MS = 55_000;

// Vercel's platform request-body cap is ~4.5MB
// (vercel.com/docs/functions/limitations). Fail fast with a clear 413 instead
// of letting the platform truncate the body mid-relay (base64 media inputs —
// lip-sync video/audio — are the risk here).
const MAX_REQUEST_BODY_BYTES = 4_500_000;

// ---- Request guards (INLINED on purpose: Vercel does not bundle relative
// cross-directory imports for /api functions — a shared module fails at
// runtime with ERR_MODULE_NOT_FOUND. Keep in sync with api/search.ts.) ----

const ALLOWED_ORIGINS = new Set([
  'https://create.gashotech.com',
  'https://gashotech.com',
  'http://localhost:3000',
  'http://localhost:5173',
]);

/**
 * This project's own Vercel preview hosts only (never blanket *.vercel.app —
 * any Vercel customer can host there). Kept as a second layer behind the
 * Clerk session check.
 */
const isProjectPreviewHost = (hostname: string): boolean =>
  /^gashochat-[a-z0-9-]+-gashotoxics-projects\.vercel\.app$/.test(hostname);

const isOwnOrigin = (origin: string): boolean => {
  if (ALLOWED_ORIGINS.has(origin)) return true;
  try {
    return isProjectPreviewHost(new URL(origin).hostname);
  } catch {
    return false;
  }
};

/** 403 when a browser Origin is present and not ours; null when allowed. */
const guardOrigin = (request: Request): Response | null => {
  const origin = request.headers.get('origin');
  return !origin || isOwnOrigin(origin) ? null : json({ error: 'Origin not allowed' }, 403);
};

const WINDOW_MS = 60_000;
const rateBuckets = new Map<string, number[]>();

/** Per-IP sliding window (per instance) — defence-in-depth, not auth. */
const guardRateLimit = (request: Request, bucket: string, maxPerMinute = 60): Response | null => {
  const fwd = request.headers.get('x-forwarded-for');
  const ip = (fwd ? fwd.split(',')[0].trim() : '') || 'unknown';
  const key = `${bucket}:${ip}`;
  const now = Date.now();
  if (rateBuckets.size > 2000) {
    for (const [k, hits] of rateBuckets) {
      if (hits.length === 0 || now - hits[hits.length - 1] > 2 * WINDOW_MS) rateBuckets.delete(k);
    }
  }
  const hits = (rateBuckets.get(key) || []).filter((t) => now - t < WINDOW_MS);
  if (hits.length >= maxPerMinute) {
    rateBuckets.set(key, hits);
    return new Response(JSON.stringify({ error: 'Rate limit exceeded, retry shortly' }), {
      status: 429,
      headers: { 'Content-Type': 'application/json', 'Retry-After': '60' },
    });
  }
  hits.push(now);
  rateBuckets.set(key, hits);
  return null;
};
// ---- End request guards ----

/** Error responses are marked so clients never retry the proxy itself. */
const PROXY_ERROR_HEADERS = { 'X-Proxy-Error': '1' };

const json = (data: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...PROXY_ERROR_HEADERS, ...headers },
  });

// ---- Client session auth (Clerk) (INLINED on purpose — same rule as the
// request guards; keep this block byte-identical across both proxy handlers.
// scripts/api_smoke.mjs asserts the two copies match.) ----

/**
 * Verify a Clerk session JWT server-side. Returns the user id, or the 401/503
 * Response to send instead. Runs BEFORE any body parsing or upstream call: an
 * anonymous request can never spend platform credits.
 */
const requireSession = async (request: Request): Promise<string | Response> => {
  const secretKey = process.env.CLERK_SECRET_KEY;
  const jwtKey = process.env.CLERK_JWT_KEY;
  if (!secretKey && !jwtKey) {
    // Fail closed, but loudly distinguishable from a bad token.
    return json({ error: 'Auth not configured on the server' }, 503);
  }
  const header = request.headers.get('authorization') || '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return json({ error: 'Authentication required' }, 401);
  try {
    const { azp, sub } = await verifyToken(match[1].trim(), { secretKey, jwtKey });
    // The site the token was issued to. Checked here and not with Clerk's `authorizedParties`,
    // which takes exact addresses only: every preview deployment has a new one.
    return azp && !isOwnOrigin(azp) ? json({ error: 'Invalid session token' }, 401) : sub;
  } catch (error) {
    const reason = (error as { reason?: string })?.reason;
    return json({ error: reason === 'token-expired' ? 'Session token expired' : 'Invalid session token' }, 401);
  }
};
// ---- End client session auth ----

// ---- Credits (INLINED on purpose — same rule as the request guards; keep this
// block byte-identical across the three proxy handlers. scripts/credits_smoke.mjs
// asserts the copies match.) ----

/** Calls on GashoTech's keys per user per UTC day: twice the largest daily allowance (Plus, 500). */
const DAILY_CALL_LIMIT = 1000;

type Price = { action: 'chat' | 'image' | 'edit' | 'video'; amount: number; model: string };

type Charge = {
  /** Sent back as X-Charge-Id. The next calls for the same message pass it as `chargeId`. */
  id: string;
  /**
   * Gives the credits back, at most once. `requestFault` means the request itself may be the
   * cause. That never refunds an earlier call's charge, because that call did deliver.
   */
  refund: (requestFault?: boolean) => Promise<void>;
};

const creditRpc = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
  const url = process.env.SUPABASE_URL || process.env.VITE_APP_SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('SUPABASE_SERVICE_ROLE_KEY or the Supabase URL is not set');
  const response = await fetch(`${url}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: { 'apikey': key, 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(5000),
    redirect: 'error',
  }).catch(() => { throw new Error(`${name} got no answer`); }); // never pass on the original text: it can hold the key
  if (!response.ok) throw new Error(`${name} answered HTTP ${response.status}`);
  return response.json();
};

const refundCharge = async (userId: string, id: string): Promise<void> => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await creditRpc('refund_platform_call', { p_user_id: userId, p_charge_id: id });
      return;
    } catch (error) {
      if (attempt === 3) {
        console.warn(`[credits] charge ${id} was not refunded: ${(error as Error).message}`);
        return;
      }
    }
  }
};

/** Charges the signed-in user before a provider call. A Response means the call must not be made. */
const chargeUser = async (userId: string, price: Price, coveredBy: unknown): Promise<Charge | Response> => {
  const parent = typeof coveredBy === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(coveredBy) ? coveredBy : null;
  const id = crypto.randomUUID();
  let result: unknown;
  try {
    result = await creditRpc('charge_platform_call', {
      p_user_id: userId,
      p_charge_id: id,
      p_action: price.action,
      p_amount: price.amount,
      p_model: price.model,
      p_daily_limit: DAILY_CALL_LIMIT,
      p_covered_by: parent,
    });
  } catch (error) {
    console.warn(`[credits] charge ${id} failed: ${(error as Error).message}`);
    await refundCharge(userId, id); // the charge may have gone through and only the answer got lost
    return json({ error: 'Your credits could not be checked — try again in a moment.', code: 'credits_unavailable' }, 503);
  }
  if (result === 'insufficient') {
    return json({ error: 'Insufficient credits. Add more credits to continue.', code: 'insufficient_credits' }, 402);
  }
  if (result === 'daily_limit') {
    return json({ error: 'You have reached today\'s usage limit. It resets at midnight UTC.', code: 'daily_limit' }, 429);
  }
  if (result !== 'charged' && result !== 'covered') {
    return json({ error: 'Your account is still being set up — reload the page and try again.', code: 'no_account' }, 409);
  }
  const covered = result === 'covered';
  const chargeId = covered ? parent : id;
  let refunded = false;
  return {
    id: chargeId,
    refund: async (requestFault = false) => {
      if (refunded || price.amount === 0 || (covered && requestFault)) return;
      refunded = true;
      await refundCharge(userId, chargeId);
    },
  };
};

/** Provider answers that the request itself can cause. */
const isRequestFault = (status: number): boolean => [400, 404, 405, 413, 414, 415, 422].includes(status);
// ---- End credits ----

// ---- Chat answers (INLINED on purpose — keep byte-identical in api/chutes.ts and
// api/openrouter.ts. scripts/credits_smoke.mjs asserts the copies match.) ----

const hasAnswer = (part?: Record<string, unknown>): boolean =>
  Boolean(part && (part.content || part.reasoning_content || part.reasoning || (part.tool_calls as unknown[] | undefined)?.length));

/** True when a complete (not streamed) chat response holds an answer. */
const isChatAnswer = (text: string): boolean => {
  try {
    return hasAnswer(JSON.parse(text)?.choices?.[0]?.message);
  } catch {
    return false;
  }
};

/**
 * Passes a chat stream through unchanged and refunds the charge when it fails:
 * - the provider reports an error or drops the connection: refund;
 * - it ends before any answer arrived: refund;
 * - the user stops it or loses the connection before any answer arrived: refund, but only if
 *   Vercel reports the disconnect. It does that only with `supportsCancellation` in vercel.json,
 *   which is not set, so this can cost the user 1 credit;
 * - `endsAt` is reached: an answer that has started ends cleanly and stays charged,
 *   otherwise refund. Without this the platform kills the function and nobody refunds.
 */
const settleChat = (
  body: ReadableStream<Uint8Array>,
  charge: Charge,
  endsAt: number,
  client: AbortSignal
): ReadableStream<Uint8Array> => {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let rest = '';
  let answered = false;
  let ended = false;
  let cancelled = false;

  /** Reads the complete lines so far. True when one of them is a provider error. */
  const readLines = (text: string): boolean => {
    rest += text;
    const lines = rest.split('\n');
    rest = lines.pop() || '';
    let failed = false;
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') {
        ended = true;
        continue;
      }
      try {
        const chunk = JSON.parse(data);
        const choice = chunk?.choices?.[0];
        if (chunk?.error || choice?.finish_reason === 'error') failed = true;
        if (hasAnswer(choice?.delta)) answered = true;
        if (choice?.finish_reason) ended = true;
      } catch {
        // Keep-alive noise.
      }
    }
    return failed;
  };

  let timer: ReturnType<typeof setTimeout>;
  const timeUp = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(0, endsAt - Date.now()));
  });

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await Promise.race([reader.read(), timeUp]);
        if (next === null) {
          reader.cancel().catch(() => undefined);
          if (!answered) await charge.refund();
          controller.enqueue(encoder.encode(answered
            ? '\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n'
            : '\n\ndata: {"error":{"message":"The model took too long to answer — try again."}}\n\n'));
          controller.close();
          return;
        }
        const failed = readLines(next.done ? `${decoder.decode()}\n` : decoder.decode(next.value, { stream: true }));
        // Refund before the end is passed on, so the balance is right when the app reloads it.
        if (failed) await charge.refund();
        else if ((ended || next.done) && !answered) await charge.refund(true);
        if (next.done) {
          clearTimeout(timer);
          controller.close();
        } else {
          controller.enqueue(next.value);
        }
      } catch (error) {
        clearTimeout(timer);
        // After a cancel, passing anything on throws here. That is not a failed answer.
        if (!client.aborted && !cancelled) await charge.refund();
        else if (!answered) await charge.refund(true);
        controller.error(error);
      }
    },
    async cancel(reason) {
      cancelled = true;
      clearTimeout(timer);
      reader.cancel(reason).catch(() => undefined);
      if (!answered) await charge.refund(true);
    },
  });
};
// ---- End chat answers ----

const CHAT_CALL = 'llm.chutes.ai/v1/chat/completions';
/** Most output tokens one chat charge buys. The app asks for 5000. */
const MAX_CHAT_TOKENS = 8192;

/**
 * Every endpoint the app uses, with its price in credits (0 = free while the user has
 * credits left). Keep the prices in step with services/creditCosts.ts, which the app
 * shows to users. scripts/credits_smoke.mjs checks both.
 */
const CHUTES_CALLS: Record<string, Price> = {
  [CHAT_CALL]: { action: 'chat', amount: 1, model: 'chat' },
  'llm.chutes.ai/v1/embeddings': { action: 'chat', amount: 0, model: 'embeddings' },
  'vonkaiser-audiodojo.chutes.ai/speak': { action: 'chat', amount: 0, model: 'speak' },
  'vonkaiser-audiodojo.chutes.ai/stt/whisper': { action: 'chat', amount: 0, model: 'whisper' },
  'vonkaiser-qwen-image-2512.chutes.ai/generate': { action: 'image', amount: 1, model: 'qwen-image-2512' },
  'vonkaiser-z-image-turbo.chutes.ai/generate': { action: 'image', amount: 1, model: 'z-image-turbo' },
  'vonkaiser-z-image-turbo.chutes.ai/v1/images/generations': { action: 'image', amount: 1, model: 'z-image-turbo' },
  'vonkaiser-imageclassic.chutes.ai/generate': { action: 'image', amount: 1, model: 'imageclassic' },
  'vonkaiser-qwen-image-edit-2511.chutes.ai/generate': { action: 'edit', amount: 1, model: 'qwen-image-edit' },
  'vonkaiser-turbowani2v.chutes.ai/generate': { action: 'video', amount: 1, model: 'wan-2.2-i2v' },
  'chutes-wan2-1-14b.chutes.ai/text2video': { action: 'video', amount: 1, model: 'wan-2.1-t2v' },
  'vonkaiser-ltx-25-video.chutes.ai/generate': { action: 'video', amount: 1, model: 'ltx-25' },
  'chutes-musetalk.chutes.ai/generate': { action: 'video', amount: 1, model: 'musetalk' },
};

/** The CHUTES_CALLS key for a target URL, or null when the app does not use it. */
const findCall = (raw: unknown): string | null => {
  try {
    const url = new URL(String(raw));
    const key = url.hostname + url.pathname;
    const plain = url.protocol === 'https:' && !url.port && !url.search && !url.username && !url.password;
    return plain && Object.hasOwn(CHUTES_CALLS, key) ? key : null;
  } catch {
    return null;
  }
};

const priceOf = (call: string, body: Record<string, unknown>): Price => {
  const price = CHUTES_CALLS[call];
  // Upscaling is an edit with more than 40 steps, and costs 2.
  if (price.action === 'edit' && !(Number(body.num_inference_steps ?? 40) <= 40)) {
    return { ...price, amount: 2, model: 'upscale' };
  }
  return { ...price, model: typeof body.model === 'string' ? body.model.slice(0, 200) : price.model };
};

/** One chat charge buys one answer of a bounded length. */
const boundChat = (body: Record<string, unknown>): Record<string, unknown> => ({
  ...body,
  n: undefined,
  best_of: undefined,
  max_completion_tokens: undefined,
  max_tokens: Math.min(Math.max(1, Math.floor(Number(body.max_tokens) || MAX_CHAT_TOKENS)), MAX_CHAT_TOKENS),
});

export async function POST(request: Request): Promise<Response> {
  const endsAt = Date.now() + TIME_LIMIT_MS;
  const blocked = guardOrigin(request) ?? guardRateLimit(request, 'chutes', 60);
  if (blocked) return blocked;
  const userId = await requireSession(request);
  if (userId instanceof Response) return userId;

  const contentLength = Number(request.headers.get('content-length') || '0');
  if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BODY_BYTES) {
    return json({ error: `Request body too large (max ${MAX_REQUEST_BODY_BYTES} bytes) — pass media inputs as URLs` }, 413);
  }

  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return json({ error: 'Invalid JSON body' }, 400);
  }
  // content-length is not always present (chunked bodies), so enforce the cap
  // on the measured body too, before JSON.parse allocates any structure.
  if (raw.length > MAX_REQUEST_BODY_BYTES) {
    return json({ error: `Request body too large (max ${MAX_REQUEST_BODY_BYTES} bytes) — pass media inputs as URLs` }, 413);
  }

  let payload: { targetUrl?: unknown; body?: unknown; userKey?: unknown; chargeId?: unknown };
  try {
    payload = JSON.parse(raw);
  } catch {
    return json({ error: 'Invalid JSON body' }, 400);
  }

  const call = findCall(payload?.targetUrl);
  if (!call) {
    return json({ error: 'Target URL not allowed' }, 400);
  }

  // Server-side only. The public VITE_ variant was removed after the 2026-10-07
  // key-leak sweep (Vite inlines VITE_* vars into the public client bundle).
  // Set CHUTES_API_KEY in Vercel env (server scope). Never reintroduce a VITE_ secret.
  const userKey = typeof payload.userKey === 'string' ? payload.userKey.trim() : '';
  const apiKey = userKey || process.env.CHUTES_API_KEY;
  if (!apiKey) {
    return json({ error: 'Chutes API key not configured on the server' }, 503);
  }

  const isChat = call === CHAT_CALL;
  let body = (payload.body && typeof payload.body === 'object' ? payload.body : {}) as Record<string, unknown>;
  let charge: Charge | null = null;
  if (!userKey) {
    const result = await chargeUser(userId, priceOf(call, body), payload.chargeId);
    if (result instanceof Response) return result;
    charge = result;
    if (isChat) body = boundChat(body);
  }

  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), Math.max(0, endsAt - Date.now()));
  try {
    const upstream = await fetch(`https://${call}`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.any([request.signal, timeout.signal]),
      redirect: 'manual',
    });

    const headers = new Headers();
    const contentType = upstream.headers.get('content-type') || '';
    if (contentType) headers.set('Content-Type', contentType);

    if (!upstream.ok) {
      await charge?.refund(isRequestFault(upstream.status));
      return new Response(upstream.body, { status: upstream.status, headers });
    }
    if (charge) headers.set('X-Charge-Id', charge.id);

    if (isChat && upstream.body && !/json/i.test(contentType)) {
      // The finally below stops this timer; settleChat keeps the time from here.
      const answer = charge ? settleChat(upstream.body, charge, endsAt, request.signal) : upstream.body;
      return new Response(answer, { status: upstream.status, headers });
    }

    // Read in full first, so a result that breaks off halfway is a failure, not a delivery.
    const result = await upstream.arrayBuffer();
    const isMedia = CHUTES_CALLS[call].action !== 'chat';
    const usable = isChat
      ? isChatAnswer(new TextDecoder().decode(result))
      : result.byteLength > 0 && !(isMedia && /json|text/i.test(contentType));
    if (charge && !usable) {
      await charge.refund(true);
      return json({ error: 'The provider returned no result — try again.' }, 502);
    }
    // Sent as a stream, because Vercel limits buffered responses to ~4.5MB.
    return new Response(new Blob([result]).stream(), { status: upstream.status, headers });
  } catch {
    if (request.signal.aborted) {
      // Cancelling an image or video, or losing the connection, keeps the charge: the provider is still paid.
      if (isChat) await charge?.refund(true);
      return json({ error: 'Client aborted' }, 499);
    }
    await charge?.refund();
    return timeout.signal.aborted
      ? json({ error: 'The provider took too long — try again.' }, 504)
      : json({ error: 'Upstream request failed' }, 502);
  } finally {
    clearTimeout(timer);
  }
}

export function GET(): Response {
  return json({ error: 'Method not allowed' }, 405);
}
