/**
 * Server-side search proxy (Vercel serverless function).
 *
 * SECURITY CONTRACT: Tavily / Brave API keys NEVER reach the browser. Search
 * calls go through this route and the credential is injected here from
 * server-side environment variables (TAVILY_API_KEY / BRAVE_API_KEY, with a
 * transitional fallback to the legacy VITE_ variants).
 *
 * - POST { provider: 'tavily' | 'brave', query, maxResults?, searchDepth?, userKey?, chargeId? }
 *   -> runs the search upstream and returns its JSON verbatim.
 * - GET -> capability probe: { tavily: boolean, brave: boolean } (whether a
 *   platform key exists for each provider; never exposes key material).
 * - userKey is an optional BYOK key; when absent the platform key is used.
 * - Credits: a search on the platform key costs 1, charged here before it is sent,
 *   unless the chat charge in chargeId covers it. A failed search is refunded here.
 *   A BYOK search is not charged.
 * - Guards: Clerk session auth (POST) + browser-Origin allowlist + per-IP
 *   rate limiting (all inlined in this file).
 * - Every locally generated error response carries `X-Proxy-Error: 1` so the
 *   client knows it is the proxy speaking (no point retrying) rather than a
 *   retryable upstream failure.
 *
 * HANDLER SIGNATURE: Vercel requires named method exports (`export function
 * GET/POST(request: Request)`) — a plain default-exported function is never
 * invoked and the function 504s. Verified against
 * https://vercel.com/docs/functions/runtimes/node-js
 */

import { verifyToken } from '@clerk/backend';

export const config = { maxDuration: 30, supportsResponseStreaming: true };

/** Stop and refund before the platform kills the function at `maxDuration`. */
const TIME_LIMIT_MS = 15_000;

// ---- Request guards (INLINED on purpose: Vercel does not bundle relative
// cross-directory imports for /api functions — a shared module fails at
// runtime with ERR_MODULE_NOT_FOUND. Keep in sync with api/chutes.ts.) ----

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

const platformKey = (provider: 'tavily' | 'brave'): string | undefined => {
  // Transitional fallback: same secret, legacy env name. Migrate to
  // TAVILY_API_KEY / BRAVE_API_KEY in Vercel and delete the VITE_ variants.
  if (provider === 'tavily') return process.env.TAVILY_API_KEY || process.env.VITE_TAVILY_API_KEY || undefined;
  return process.env.BRAVE_API_KEY || process.env.VITE_BRAVE_API_KEY || undefined;
};

const runTavily = (
  key: string,
  query: string,
  maxResults: number,
  searchDepth: string,
  signal: AbortSignal
): Promise<Response> =>
  fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      api_key: key,
      query,
      search_depth: searchDepth,
      include_answer: true,
      include_raw_content: false,
      max_results: maxResults,
      include_domains: [],
      exclude_domains: [],
    }),
    signal,
    redirect: 'manual',
  });

const runBrave = (key: string, query: string, maxResults: number, signal: AbortSignal): Promise<Response> => {
  const target = new URL('https://api.search.brave.com/res/v1/web/search');
  target.searchParams.set('q', query);
  target.searchParams.set('count', String(maxResults));

  return fetch(target, {
    method: 'GET',
    headers: {
      'Accept': 'application/json',
      'X-Subscription-Token': key,
    },
    signal,
    redirect: 'manual',
  });
};

export function GET(request: Request): Response {
  const blocked = guardOrigin(request) ?? guardRateLimit(request, 'search', 120);
  if (blocked) return blocked;
  return json({
    tavily: Boolean(platformKey('tavily')),
    brave: Boolean(platformKey('brave')),
  });
}

export function PUT(): Response {
  return json({ error: 'Method not allowed' }, 405);
}

export async function POST(request: Request): Promise<Response> {
  const blocked = guardOrigin(request) ?? guardRateLimit(request, 'search', 60);
  if (blocked) return blocked;
  const userId = await requireSession(request);
  if (userId instanceof Response) return userId;

  let payload: {
    provider?: unknown;
    query?: unknown;
    maxResults?: unknown;
    searchDepth?: unknown;
    userKey?: unknown;
    chargeId?: unknown;
  };
  try {
    payload = await request.json();
  } catch {
    return json({ error: 'Invalid JSON body' }, 400);
  }

  const provider = payload?.provider === 'tavily' || payload?.provider === 'brave' ? payload.provider : null;
  if (!provider) {
    return json({ error: 'Unknown search provider' }, 400);
  }
  if (typeof payload.query !== 'string' || payload.query.trim().length === 0) {
    return json({ error: 'Missing query' }, 400);
  }

  const userKey = typeof payload.userKey === 'string' ? payload.userKey.trim() : '';
  const key = userKey || platformKey(provider);
  if (!key) {
    return json({ error: `No ${provider} API key configured on the server` }, 503);
  }

  const maxResults = typeof payload.maxResults === 'number' && payload.maxResults > 0
    ? Math.min(Math.floor(payload.maxResults), 20)
    : 5;
  const searchDepth = payload.searchDepth === 'advanced' ? 'advanced' : 'basic';

  let charge: Charge | null = null;
  if (!userKey) {
    const result = await chargeUser(userId, { action: 'chat', amount: 1, model: `web_search:${provider}` }, payload.chargeId);
    if (result instanceof Response) return result;
    charge = result;
  }

  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(TIME_LIMIT_MS)]);
    const upstream = provider === 'tavily'
      ? await runTavily(key, payload.query, maxResults, searchDepth, signal)
      : await runBrave(key, payload.query, maxResults, signal);
    const text = await upstream.text();
    const headers: Record<string, string> = { 'Content-Type': upstream.headers.get('content-type') || 'application/json' };
    if (!upstream.ok) await charge?.refund(isRequestFault(upstream.status));
    else if (charge) headers['X-Charge-Id'] = charge.id;
    return new Response(text, { status: upstream.status, headers });
  } catch {
    // A cancelled search keeps the charge, because the provider is still paid.
    if (!request.signal.aborted) await charge?.refund();
    return request.signal.aborted
      ? json({ error: 'Client aborted' }, 499)
      : json({ error: 'Search request failed' }, 502);
  }
}
