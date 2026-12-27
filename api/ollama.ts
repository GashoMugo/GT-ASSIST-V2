/**
 * Ollama cloud proxy (Vercel serverless function), own key only.
 *
 * The person's key arrives per request in the `X-Ollama-Key` header, is used for
 * that one call to a fixed ollama.com address, and is never logged, stored or
 * echoed. There is no platform key here, so this route cannot spend our credit.
 *
 * - POST { body } -> streams the chat completion back.
 * - GET ?action=models -> public model list.
 * - GET ?action=test-key -> balance lookup to check the key.
 * - Guards: Clerk session auth + browser-Origin allowlist + per-IP rate limit +
 *   body size cap (inlined; Vercel does not bundle relative imports for /api).
 */

import { verifyToken } from '@clerk/backend';

export const config = { maxDuration: 60, supportsResponseStreaming: true };

// Vercel's platform request-body cap is ~4.5MB.
const MAX_REQUEST_BODY_BYTES = 4_500_000;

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
 * This project's own Vercel preview hosts, which end in the account name. Kept
 * as a second layer behind the Clerk session check.
 */
const isProjectPreviewHost = (hostname: string): boolean =>
  /^gashochat-[a-z0-9-]+-gashotoxics-projects\.vercel\.app$/.test(hostname);

/** 403 when a browser Origin is present and not ours; null when allowed. */
const guardOrigin = (request: Request): Response | null => {
  const origin = request.headers.get('origin');
  if (!origin) return null;
  if (ALLOWED_ORIGINS.has(origin)) return null;
  try {
    if (isProjectPreviewHost(new URL(origin).hostname)) return null;
  } catch {
    // fall through to reject
  }
  return json({ error: 'Origin not allowed' }, 403);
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
 * Verify a Clerk session JWT server-side. Returns null when authenticated, or
 * the 401/503 Response to send instead. Runs BEFORE any body parsing or
 * upstream call: an anonymous request can never spend platform credits.
 */
const requireSession = async (request: Request): Promise<Response | null> => {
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
    await verifyToken(match[1].trim(), { secretKey, jwtKey });
    return null;
  } catch (error) {
    const reason = (error as { reason?: string })?.reason;
    return json({ error: reason === 'token-expired' ? 'Session token expired' : 'Invalid session token' }, 401);
  }
};
// ---- End client session auth ----

// Fixed provider addresses. Nothing the browser sends can change them.
const UPSTREAM_CHAT = 'https://ollama.com/v1/chat/completions';
const UPSTREAM_MODELS = 'https://ollama.com/v1/models';
const UPSTREAM_BALANCE = 'https://ollama.com/api/balance';

/** Chat fields relayed upstream. Everything else the client sends is dropped. */
const ALLOWED_CHAT_FIELDS = ['model', 'messages', 'stream', 'max_tokens', 'temperature', 'top_p', 'stop', 'seed'] as const;
const MAX_TOKENS_CAP = 8192;
const MODEL_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,119}$/;

/** The person's own key from the request header. Plain printable tokens only. */
const readUserKey = (request: Request): string | null => {
  const key = (request.headers.get('x-ollama-key') || '').trim();
  return /^[\x21-\x7e]{10,512}$/.test(key) ? key : null;
};

/** Text only: a string, or a list of text parts. */
const isTextMessage = (message: unknown): boolean => {
  if (!message || typeof message !== 'object') return false;
  const content = (message as { content?: unknown }).content;
  if (content === undefined || content === null || typeof content === 'string') return true;
  return Array.isArray(content) && content.every((part) =>
    (part as { type?: unknown })?.type === 'text' && typeof (part as { text?: unknown }).text === 'string');
};

/** Upstream bodies are never relayed on errors: only the status and our own words. */
const upstreamError = (status: number): Response => {
  // 401 is kept for our own sign-in check, so a refused key is 403.
  if (status === 401 || status === 403) return json({ error: 'Key rejected' }, 403);
  if (status === 402) return json({ error: 'Your Ollama account needs credit' }, 402);
  if (status === 429) return json({ error: 'Ollama rate limit reached' }, 429);
  if (status >= 400) return json({ error: `Ollama error (HTTP ${status})` }, status);
  return json({ error: 'Upstream request failed' }, 502);
};

export async function POST(request: Request): Promise<Response> {
  const blocked = guardOrigin(request) ?? guardRateLimit(request, 'ollama', 60);
  if (blocked) return blocked;
  const unauthed = await requireSession(request);
  if (unauthed) return unauthed;

  // Own key only: there is no platform key on this route.
  const userKey = readUserKey(request);
  if (!userKey) return json({ error: 'Add your Ollama key in Settings' }, 400);

  if (Number(request.headers.get('content-length') || '0') > MAX_REQUEST_BODY_BYTES) {
    return json({ error: 'Request body too large' }, 413);
  }
  let chatBody: Record<string, unknown>;
  try {
    const raw = await request.text();
    if (raw.length > MAX_REQUEST_BODY_BYTES) return json({ error: 'Request body too large' }, 413);
    chatBody = (JSON.parse(raw) as { body?: Record<string, unknown> })?.body as Record<string, unknown>;
  } catch {
    return json({ error: 'Invalid JSON body' }, 400);
  }
  if (!chatBody || typeof chatBody !== 'object' || Array.isArray(chatBody)) {
    return json({ error: 'Missing chat body' }, 400);
  }
  if (typeof chatBody.model !== 'string' || !MODEL_ID.test(chatBody.model)) {
    return json({ error: 'Invalid model' }, 400);
  }
  if (!Array.isArray(chatBody.messages) || !chatBody.messages.every(isTextMessage)) {
    return json({ error: 'Only text messages are supported' }, 400);
  }

  const relayBody: Record<string, unknown> = {};
  for (const field of ALLOWED_CHAT_FIELDS) {
    if (chatBody[field] !== undefined) relayBody[field] = chatBody[field];
  }
  relayBody.stream = chatBody.stream !== false;
  if (typeof relayBody.max_tokens === 'number' && Number.isFinite(relayBody.max_tokens)) {
    relayBody.max_tokens = Math.min(Math.max(1, Math.floor(relayBody.max_tokens)), MAX_TOKENS_CAP);
  } else {
    delete relayBody.max_tokens;
  }

  let upstream: Response;
  try {
    upstream = await fetch(UPSTREAM_CHAT, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${userKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(relayBody),
      redirect: 'manual',
      signal: request.signal,
    });
  } catch (error) {
    if ((error as Error).name === 'AbortError') return json({ error: 'Client aborted' }, 499);
    return json({ error: 'Upstream request failed' }, 502);
  }
  if (!upstream.ok) return upstreamError(upstream.status);

  const headers = new Headers();
  const contentType = upstream.headers.get('content-type');
  if (contentType) headers.set('Content-Type', contentType);
  return new Response(upstream.body, { status: upstream.status, headers });
}

export async function GET(request: Request): Promise<Response> {
  const blocked = guardOrigin(request) ?? guardRateLimit(request, 'ollama', 60);
  if (blocked) return blocked;
  const unauthed = await requireSession(request);
  if (unauthed) return unauthed;

  const action = new URL(request.url).searchParams.get('action');

  if (action === 'models') {
    // The catalogue is public, so no key is sent with it.
    try {
      const upstream = await fetch(UPSTREAM_MODELS, { headers: { Accept: 'application/json' }, redirect: 'manual' });
      if (!upstream.ok) throw new Error('models unavailable');
      const payload = (await upstream.json()) as { data?: Array<{ id?: unknown }> };
      const models = (Array.isArray(payload.data) ? payload.data : [])
        .map((m) => m?.id)
        .filter((id): id is string => typeof id === 'string' && MODEL_ID.test(id))
        .map((id) => ({ id }));
      return json({ models });
    } catch {
      return json({ error: 'Ollama model list unavailable' }, 503);
    }
  }

  if (action === 'test-key') {
    const userKey = readUserKey(request);
    if (!userKey) return json({ valid: false, error: 'No key supplied' }, 400);
    // The balance check costs nothing and tells the person whether they have credit.
    let upstream: Response;
    try {
      upstream = await fetch(UPSTREAM_BALANCE, {
        headers: { 'Authorization': `Bearer ${userKey}` },
        redirect: 'manual',
      });
    } catch {
      return json({ valid: false, error: 'Ollama unreachable' });
    }
    if (upstream.status === 401 || upstream.status === 403) return json({ valid: false, error: 'Key rejected' });
    if (!upstream.ok) return json({ valid: false, error: `Ollama error (HTTP ${upstream.status})` });
    type Balance = { balance_usd?: unknown };
    const data = (await upstream.json().catch(() => ({}))) as { included?: Balance; purchased?: Balance };
    const amounts = [data?.included?.balance_usd, data?.purchased?.balance_usd]
      .filter((v): v is number => typeof v === 'number');
    return json({ valid: true, credit_usd: amounts.length ? amounts.reduce((a, b) => a + b, 0) : null });
  }

  return json({ error: 'Unknown action' }, 400);
}

export function PUT(): Response {
  return json({ error: 'Method not allowed' }, 405);
}
