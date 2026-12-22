/**
 * Server-side OpenRouter proxy (Vercel serverless function).
 *
 * Modes (chat text only — media/TTS/STT stay on the Chutes proxy):
 * - Server-key mode: OPENROUTER_API_KEY from server env, restricted to the
 *   live free/stealth text-model allowlist fetched from
 *   https://openrouter.ai/api/v1/models and cached in memory for 30min (last
 *   good list survives a failed refresh). No env key -> 503 (never a silent
 *   fallback to Chutes). No list at all -> 503, never open.
 * - BYO mode: the user's key arrives per request in the `X-OpenRouter-Key`
 *   header, is used for that one upstream call, and is never logged, stored or
 *   echoed (no key in any response body/header, no console output, no model
 *   call log). Same free/stealth allowlist: the BYO key buys the user's own
 *   rate limit, never a paid model (owner decision 2026-11-27).
 * - Every upstream call also carries provider.max_price = 0 on all cost fields
 *   (OpenRouter refuses to route to anything billable) and usage.include; a
 *   non-zero reported cost denylists the model for the life of the instance.
 *
 * - Credits: a message on the server key costs 1, charged here before it is sent and
 *   refunded here if it fails. A BYO key is not charged.
 *
 * - POST { body: {...chat completion body...}, chargeId? } -> streams the upstream
 *   SSE response straight through. Only `type: "function"` tools are forwarded.
 * - GET ?action=models -> allowlisted model list for the picker (Free or
 *   Stealth flags included) in both modes.
 * - GET ?action=test-key -> validates the BYO key via /api/v1/key and returns
 *   remaining credit. Never echoes the key.
 * - Guards: Clerk session auth + browser-Origin allowlist + per-IP rate
 *   limiting + request-body size cap (inlined; Vercel does not bundle relative
 *   cross-directory imports for /api functions).
 *
 * HANDLER SIGNATURE: Vercel requires named method exports (`export function
 * POST(request: Request)`), a plain default-exported function 504s.
 */

import { verifyToken } from '@clerk/backend';

// 60s is deploy-safe on every Vercel plan (Hobby cap).
export const config = { maxDuration: 60, supportsResponseStreaming: true };

/** Stop and refund before the platform kills the function at `maxDuration`. */
const TIME_LIMIT_MS = 55_000;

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

const UPSTREAM_CHAT = 'https://openrouter.ai/api/v1/chat/completions';

/**
 * Fields the route relays upstream. Anything else the client sends — `models`
 * (fallback arrays), `route`, `provider`, `plugins`, `transforms`,
 * `web_search_options`, `presence_penalty`/`frequency_penalty` — is dropped
 * before the call: those extras can spend the key on paid routing/features
 * (AEGIS H-1).
 */
const ALLOWED_CHAT_FIELDS = [
  'model', 'messages', 'stream', 'max_tokens', 'temperature', 'top_p', 'stop',
  'seed', 'tools', 'tool_choice', 'response_format',
] as const;
// Paid variants of an allowlisted id (`:online` runs web search, `:nitro`
// picks the fastest paid host, `:floor` the cheapest paid). Never forwarded.
const PAID_VARIANT_SUFFIX = /:(online|nitro|floor)$/i;
const MAX_TOKENS_CAP = 8192;
const UPSTREAM_MODELS = 'https://openrouter.ai/api/v1/models';
const UPSTREAM_KEY = 'https://openrouter.ai/api/v1/key';

/** OpenRouter's own router can pick a paid model — never allowlisted. */
const AUTO_ROUTER = /^openrouter\/auto(?:$|[-/:])/i;

// Attribution headers OpenRouter uses for app ranking/limits.
const ATTRIBUTION_HEADERS = {
  'HTTP-Referer': 'https://create.gashotech.com',
  'X-Title': 'GashoTech Create',
};

type UpstreamModel = {
  id?: unknown;
  name?: unknown;
  pricing?: unknown;
  architecture?: { output_modalities?: unknown; input_modalities?: unknown };
  supported_parameters?: unknown;
  context_length?: unknown;
};

type ModelInfo = {
  id: string;
  name: string;
  free: boolean;
  /** Free without `:free`: a cloaked/stealth id — usually logs prompts for training. */
  stealth: boolean;
  promptPrice: string;
  completionPrice: string;
  /** What the model accepts (I1 gate + I2 picker badge). */
  inputModalities: string[];
  supportedParameters: string[];
  contextLength: number;
};

const MODELS_TTL_MS = 30 * 60 * 1000;
let modelsCache: { at: number; models: UpstreamModel[] } | null = null;
/** Models that reported a non-zero cost. Instance-local, fail-closed. */
const paidModels = new Set<string>();

const fetchUpstreamModels = async (): Promise<UpstreamModel[]> => {
  if (modelsCache && Date.now() - modelsCache.at < MODELS_TTL_MS) return modelsCache.models;
  try {
    const res = await fetch(UPSTREAM_MODELS, { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`models HTTP ${res.status}`);
    const payload = (await res.json()) as { data?: unknown };
    const models = Array.isArray(payload.data) ? (payload.data as UpstreamModel[]) : [];
    if (models.length === 0) throw new Error('models list empty');
    modelsCache = { at: Date.now(), models };
    return models;
  } catch (error) {
    // A failed refresh keeps serving the last good list; with no list at all
    // the caller fails closed (503).
    if (modelsCache) return modelsCache.models;
    throw error;
  }
};

/** Text-output models only: absent modality data is kept, anything that can
 *  emit audio/image/video is not a chat model and is dropped. */
const isTextModel = (m: UpstreamModel): boolean => {
  const out = m.architecture?.output_modalities;
  if (!Array.isArray(out) || out.length === 0) return true;
  return out.every((modality) => modality === 'text');
};

/**
 * Free/stealth = EVERY pricing field is zero or absent: prompt, completion,
 * request, image, web_search, internal_reasoning, input_cache_read,
 * input_cache_write, audio — and any field OpenRouter adds later (the loop
 * checks them all, so a new cost field fails closed).
 */
const hasZeroPricing = (m: UpstreamModel): boolean => {
  const pricing = m.pricing;
  if (pricing === undefined || pricing === null) return true;
  if (typeof pricing !== 'object') return false;
  return Object.values(pricing as Record<string, unknown>).every(
    (value) => value === undefined || value === null || value === '' || Number(value) === 0
  );
};

const isAllowlisted = (m: UpstreamModel): boolean =>
  typeof m.id === 'string' &&
  isTextModel(m) &&
  hasZeroPricing(m) &&
  !AUTO_ROUTER.test(m.id) &&
  !PAID_VARIANT_SUFFIX.test(m.id) &&
  !paidModels.has(m.id);

const stringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

const toModelInfo = (m: UpstreamModel): ModelInfo => {
  const id = String(m.id);
  return {
    id,
    name: typeof m.name === 'string' ? m.name : id,
    free: true,
    // `openrouter/*` ids are OpenRouter's own free routes, not cloaked models.
    stealth: !id.endsWith(':free') && !id.startsWith('openrouter/'),
    promptPrice: String((m.pricing as { prompt?: unknown } | undefined)?.prompt ?? '0'),
    completionPrice: String((m.pricing as { completion?: unknown } | undefined)?.completion ?? '0'),
    inputModalities: stringList(m.architecture?.input_modalities),
    supportedParameters: stringList(m.supported_parameters),
    contextLength: typeof m.context_length === 'number' ? m.context_length : 0,
  };
};

// ---- Image input validation (I1) ----

const MAX_IMAGES = 4;
/** Total base64 payload, approx bytes. The platform body cap is ~4.5MB. */
const MAX_IMAGE_BASE64 = 3_500_000;
const DATA_IMAGE_PREFIX = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*$/i;

/** https only (no http/file/javascript), and never a private or internal host. */
const isAllowedImageUrl = (url: string): boolean => {
  if (url.startsWith('data:')) return DATA_IMAGE_PREFIX.test(url);
  if (!/^https:\/\//i.test(url)) return false;
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) return false;
    if (host === '::1' || host === '0.0.0.0') return false;
    if (/^(127\.|10\.|0\.|169\.254\.|192\.168\.)/.test(host)) return false;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return false;
    return true;
  } catch {
    return false;
  }
};

/**
 * Only `{type:"text"}` and `{type:"image_url"}` parts may reach a provider, images
 * only when the model lists "image" in input_modalities (free vision models).
 */
const validateMessages = (messages: unknown, model: ModelInfo): Response | null => {
  if (messages === undefined || messages === null) return null;
  if (!Array.isArray(messages)) return json({ error: 'Invalid messages' }, 400);
  const vision = model.inputModalities.includes('image');
  let images = 0;
  let base64Chars = 0;

  for (const message of messages) {
    if (!message || typeof message !== 'object') return json({ error: 'Invalid message' }, 400);
    const content = (message as { content?: unknown }).content;
    if (content === undefined || content === null || typeof content === 'string') continue;
    if (!Array.isArray(content)) return json({ error: 'Invalid message content' }, 400);

    for (const part of content) {
      const type = (part as { type?: unknown })?.type;
      if (type === 'text') {
        if (typeof (part as { text?: unknown }).text !== 'string') return json({ error: 'Invalid text part' }, 400);
        continue;
      }
      if (type !== 'image_url') return json({ error: 'Unsupported message part' }, 400);
      const url = (part as { image_url?: { url?: unknown } }).image_url?.url;
      if (typeof url !== 'string' || !isAllowedImageUrl(url)) {
        return json({ error: 'Unsupported image URL — data:image or https only' }, 400);
      }
      images += 1;
      if (url.startsWith('data:')) base64Chars += url.length;
    }
  }

  if (images === 0) return null;
  if (!vision) return json({ error: "This model can't read images — pick a model marked Vision" }, 400);
  if (images > MAX_IMAGES) return json({ error: `Too many images (max ${MAX_IMAGES})` }, 400);
  if (base64Chars > MAX_IMAGE_BASE64) return json({ error: 'Image too large' }, 413);
  return null;
};

/** The one allowlist both modes share. Throws only when there is no list at all. */
const allowlistedModels = async (): Promise<ModelInfo[]> =>
  (await fetchUpstreamModels()).filter(isAllowlisted).map(toModelInfo);

/**
 * A free model that reports a cost was billed anyway: WARN (model id only,
 * never the key) and denylist it. Reads the stream tail, where OpenRouter puts
 * the final usage chunk.
 * shortcut: only cost inside a flat `usage` object is detected, compact JSON.
 */
const noteUsageCost = (model: string, text: string): void => {
  const match = /"usage"\s*:\s*\{[^{}]*?"cost"\s*:\s*([0-9.eE+-]+)/.exec(text);
  if (match && Number(match[1]) > 0) {
    paidModels.add(model);
    console.warn(`[openrouter] non-zero cost reported for ${model} — denylisted`);
  }
};

/** Passes the upstream stream through untouched while watching its tail. */
const guardStream = (body: ReadableStream<Uint8Array>, model: string): ReadableStream<Uint8Array> => {
  const decoder = new TextDecoder();
  let tail = '';
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        controller.enqueue(chunk);
        tail = (tail + decoder.decode(chunk, { stream: true })).slice(-4096);
      },
      flush() {
        noteUsageCost(model, tail + decoder.decode());
      },
    })
  );
};

/** BYO key from the request header. Rejects anything that is not a plain token. */
const readUserKey = (request: Request): string | null => {
  const raw = request.headers.get('x-openrouter-key');
  if (raw === null) return null;
  const key = raw.trim();
  if (!/^[\x21-\x7e]{10,512}$/.test(key)) return 'invalid';
  return key;
};

export async function POST(request: Request): Promise<Response> {
  const endsAt = Date.now() + TIME_LIMIT_MS;
  const blocked = guardOrigin(request) ?? guardRateLimit(request, 'openrouter', 60);
  if (blocked) return blocked;
  const userId = await requireSession(request);
  if (userId instanceof Response) return userId;

  const contentLength = Number(request.headers.get('content-length') || '0');
  if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BODY_BYTES) {
    return json({ error: `Request body too large (max ${MAX_REQUEST_BODY_BYTES} bytes)` }, 413);
  }

  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return json({ error: 'Invalid JSON body' }, 400);
  }
  if (raw.length > MAX_REQUEST_BODY_BYTES) {
    return json({ error: `Request body too large (max ${MAX_REQUEST_BODY_BYTES} bytes)` }, 413);
  }

  let payload: { body?: unknown; chargeId?: unknown };
  try {
    payload = JSON.parse(raw);
  } catch {
    return json({ error: 'Invalid JSON body' }, 400);
  }
  const chatBody = payload?.body;
  if (!chatBody || typeof chatBody !== 'object' || Array.isArray(chatBody)) {
    return json({ error: 'Missing chat body' }, 400);
  }
  const model = (chatBody as { model?: unknown }).model;
  if (typeof model !== 'string' || model.length === 0) {
    return json({ error: 'Missing model' }, 400);
  }

  const userKey = readUserKey(request);
  if (userKey === 'invalid') return json({ error: 'Invalid key header' }, 400);

  const apiKey = userKey || process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    // Never fall back silently to Chutes (spec: free mode is a distinct mode).
    return json({ error: 'OpenRouter free mode not configured' }, 503);
  }

  // Free/stealth allowlist in BOTH modes: a BYO key buys the user's own rate
  // limit, never a paid model (owner decision 2026-11-27).
  let allowedModels: ModelInfo[];
  try {
    allowedModels = await allowlistedModels();
  } catch {
    // No list at all -> fail closed.
    return json({ error: 'OpenRouter model list unavailable' }, 503);
  }
  if (allowedModels.length === 0) {
    return json({ error: 'OpenRouter model list unavailable' }, 503);
  }
  const target = allowedModels.find((m) => m.id === model);
  if (PAID_VARIANT_SUFFIX.test(model) || !target) {
    return json({ error: 'Model not available — free or stealth models only' }, 400);
  }

  // Relay chat fields only: OpenRouter `plugins`/`provider` extras can spend the
  // key on paid features the app never asked for (AEGIS H-1).
  const relayBody: Record<string, unknown> = {};
  for (const field of ALLOWED_CHAT_FIELDS) {
    const value = (chatBody as Record<string, unknown>)[field];
    if (value !== undefined) relayBody[field] = value;
  }
  // Function tools run in the app. OpenRouter's own tools (such as its web search) are paid.
  const isFunction = (tool: unknown): boolean => (tool as { type?: unknown } | null)?.type === 'function';
  const tools = Array.isArray(relayBody.tools) ? relayBody.tools.filter(isFunction) : [];
  if (tools.length > 0) relayBody.tools = tools;
  else delete relayBody.tools;
  if (tools.length === 0 || (typeof relayBody.tool_choice === 'object' && !isFunction(relayBody.tool_choice))) {
    delete relayBody.tool_choice;
  }
  relayBody.stream = (chatBody as { stream?: unknown }).stream !== false;
  if (typeof relayBody.max_tokens === 'number' && Number.isFinite(relayBody.max_tokens)) {
    relayBody.max_tokens = Math.min(Math.max(1, Math.floor(relayBody.max_tokens)), MAX_TOKENS_CAP);
  } else {
    delete relayBody.max_tokens;
  }
  // I1: only text + well-formed image parts, and images only for a vision model.
  const invalid = validateMessages(relayBody.messages, target);
  if (invalid) return invalid;
  // Hard upstream budget guard: OpenRouter refuses to route to anything that
  // costs money, whatever the model id says (D2d).
  relayBody.provider = { max_price: { prompt: 0, completion: 0, request: 0, image: 0 } };
  relayBody.usage = { include: true };

  let charge: Charge | null = null;
  if (!userKey) {
    const result = await chargeUser(userId, { action: 'chat', amount: 1, model: `openrouter_free:${model}` }, payload.chargeId);
    if (result instanceof Response) return result;
    charge = result;
  }

  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), Math.max(0, endsAt - Date.now()));
  try {
    const upstream = await fetch(UPSTREAM_CHAT, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        ...ATTRIBUTION_HEADERS,
      },
      body: JSON.stringify(relayBody),
      signal: AbortSignal.any([request.signal, timeout.signal]),
    });

    if (!upstream.ok) await charge?.refund(isRequestFault(upstream.status));
    if (upstream.status === 429) {
      return json(
        {
          error: userKey
            ? 'OpenRouter rate limit reached — try again later'
            : 'Free daily limit reached — add your own OpenRouter key in Settings or try later',
        },
        429
      );
    }
    if (upstream.status === 401 || upstream.status === 403) {
      // Never relay the upstream auth body (defence against any key echo).
      return json({ error: 'Key rejected' }, 401);
    }
    if (!upstream.ok) {
      return json({ error: `OpenRouter error (HTTP ${upstream.status})` }, upstream.status);
    }

    const headers = new Headers();
    const contentType = upstream.headers.get('content-type') || '';
    if (contentType) headers.set('Content-Type', contentType);
    if (charge) headers.set('X-Charge-Id', charge.id);
    if (relayBody.stream === false || !upstream.body || /json/i.test(contentType)) {
      const text = await upstream.text();
      noteUsageCost(model, text);
      if (!isChatAnswer(text)) await charge?.refund(true);
      return new Response(text, { status: upstream.status, headers });
    }
    // The finally below stops this timer; settleChat keeps the time from here.
    const answer = guardStream(upstream.body, model);
    return new Response(charge ? settleChat(answer, charge, endsAt, request.signal) : answer, {
      status: upstream.status,
      headers,
    });
  } catch {
    if (request.signal.aborted) {
      await charge?.refund(true);
      return json({ error: 'Client aborted' }, 499);
    }
    await charge?.refund();
    return timeout.signal.aborted
      ? json({ error: 'The model took too long to answer — try again.' }, 504)
      : json({ error: 'Upstream request failed' }, 502);
  } finally {
    clearTimeout(timer);
  }
}

export async function GET(request: Request): Promise<Response> {
  const blocked = guardOrigin(request) ?? guardRateLimit(request, 'openrouter', 60);
  if (blocked) return blocked;
  const userId = await requireSession(request);
  if (userId instanceof Response) return userId;

  const action = new URL(request.url).searchParams.get('action');

  if (action === 'models') {
    const userKey = readUserKey(request);
    if (userKey === 'invalid') return json({ error: 'Invalid key header' }, 400);
    let models: ModelInfo[];
    try {
      models = await allowlistedModels();
    } catch {
      return json({ error: 'OpenRouter model list unavailable' }, 503);
    }
    // `:free` ids first: they are the ones with a published free pool.
    models.sort((a, b) => Number(a.stealth) - Number(b.stealth));
    return json({ mode: userKey ? 'byok' : 'server', models });
  }

  if (action === 'test-key') {
    const userKey = readUserKey(request);
    if (!userKey || userKey === 'invalid') return json({ valid: false, error: 'No key supplied' }, 400);
    let upstream: Response;
    try {
      upstream = await fetch(UPSTREAM_KEY, {
        headers: { 'Authorization': `Bearer ${userKey}`, 'Content-Type': 'application/json', ...ATTRIBUTION_HEADERS },
      });
    } catch {
      return json({ valid: false, error: 'OpenRouter unreachable' });
    }
    if (upstream.status === 401 || upstream.status === 403) return json({ valid: false, error: 'Key rejected' });
    if (!upstream.ok) return json({ valid: false, error: `OpenRouter error (HTTP ${upstream.status})` });
    const payload = (await upstream.json().catch(() => ({}))) as { data?: Record<string, unknown> };
    const data = payload?.data ?? {};
    return json({
      valid: true,
      label: data.label ?? null,
      is_free_tier: data.is_free_tier ?? null,
      limit: data.limit ?? null,
      limit_remaining: data.limit_remaining ?? null,
      usage: data.usage ?? null,
    });
  }

  return json({ error: 'Unknown action' }, 400);
}

export function PUT(): Response {
  return json({ error: 'Method not allowed' }, 405);
}
