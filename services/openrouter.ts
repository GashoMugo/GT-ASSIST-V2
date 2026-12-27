/**
 * OpenRouter chat client (spec 2026-11-27).
 *
 * Lives beside services/chutes.ts and reuses its whole streaming path: this
 * class only swaps the proxy endpoint and auth shape, so the chat UI, cache,
 * tool loop and model-call logging stay identical for both providers.
 *
 * - Server-key mode (`openrouter-free`): no key on the client; /api/openrouter
 *   injects OPENROUTER_API_KEY and restricts the model to the free allowlist.
 * - BYO mode (`openrouter-byok`): the key is read from localStorage and sent
 *   ONLY as the `X-OpenRouter-Key` header on that request.
 */

import { AppSettings } from '../types';
import { ChutesService } from './chutes';
import { authHeaders } from './authToken';
import { getOpenRouterKey } from './openrouterKey';
import { registerModelCaps, registerOpenRouterModelIds } from './modelCaps';
import { FREE_FALLBACK_MODELS } from './chatFallback';
import type { ModelCallMode } from './modelCallLog';

const PROXY_URL = '/api/openrouter';
const MODELS_TTL_MS = 60 * 60 * 1000;

export type OpenRouterModel = {
  id: string;
  name: string;
  free: boolean;
  /** Free cloaked model: may log prompts for training (shown in the picker). */
  stealth: boolean;
  promptPrice: string;
  completionPrice: string;
  /** From /api/v1/models architecture.input_modalities (I2 vision badge + I5 caps). */
  inputModalities?: string[];
  supportedParameters?: string[];
  contextLength?: number;
};

type ModelCallInfo = { mode: ModelCallMode; model: string; prompt: string };

const modelsCache = new Map<string, { at: number; models: OpenRouterModel[] }>();

/** Model list for the picker (cached ~1h per mode). */
export const fetchOpenRouterModels = async (userKey = ''): Promise<OpenRouterModel[]> => {
  const cacheKey = userKey ? 'byok' : 'server';
  const hit = modelsCache.get(cacheKey);
  if (hit && Date.now() - hit.at < MODELS_TTL_MS) return hit.models;

  const headers: Record<string, string> = { ...(await authHeaders()) };
  if (userKey) headers['X-OpenRouter-Key'] = userKey;

  const res = await fetch(`${PROXY_URL}?action=models`, { headers });
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) throw new Error('Sign in to see models');
    throw new Error(res.status === 503 ? 'OpenRouter free mode not configured' : `Model list unavailable (HTTP ${res.status})`);
  }
  const data = (await res.json()) as { models?: OpenRouterModel[] };
  const models = Array.isArray(data.models) ? data.models : [];
  // Keep the capability table hot: the payload builder is synchronous and the
  // allowlist is identical in both modes.
  for (const model of models) {
    const caps = {
      vision: (model.inputModalities ?? []).includes('image'),
      tools: (model.supportedParameters ?? []).includes('tools'),
      audio: (model.inputModalities ?? []).includes('audio'),
      video: (model.inputModalities ?? []).includes('video'),
      contextLength: model.contextLength ?? 0,
    };
    registerModelCaps('openrouter-free', model.id, caps);
    registerModelCaps('openrouter-byok', model.id, caps);
  }
  registerOpenRouterModelIds(models.map((m) => m.id));
  modelsCache.set(cacheKey, { at: Date.now(), models });
  return models;
};

/** Validate a BYO key server-side (/api/v1/key) without ever storing it. */
export const testOpenRouterKey = async (key: string): Promise<{ valid: boolean; message: string }> => {
  const headers: Record<string, string> = { ...(await authHeaders()), 'X-OpenRouter-Key': key.trim() };
  let data: { valid?: boolean; error?: string; label?: unknown; limit_remaining?: unknown };
  try {
    const res = await fetch(`${PROXY_URL}?action=test-key`, { headers });
    data = (await res.json()) as typeof data;
  } catch {
    return { valid: false, message: 'Could not reach the server' };
  }
  if (!data.valid) return { valid: false, message: data.error === 'Key rejected' ? 'OpenRouter refused this key. Copy it again and retry.' : 'The key could not be checked just now. Please try again.' };
  const remaining = typeof data.limit_remaining === 'number' ? ` Credit left on it: ${data.limit_remaining}.` : '';
  return { valid: true, message: `The key works.${remaining}` };
};

/**
 * Turn raw proxy errors into the exact user-facing hints in the spec.
 * "Add your own key" appears ONLY on a real 429 daily limit or a server-answered
 * 503; a 401 is a session problem, never a missing personal key (F1/F4).
 */
export const describeOpenRouterError = (error: unknown, hasUserKey = false): string => {
  const raw = error instanceof Error ? error.message : String(error);
  const status = /LLM Error: (\d{3})/.exec(raw)?.[1];
  if (status === '429') {
    return hasUserKey
      ? 'OpenRouter says your key has reached its free limit. Please try again later.'
      : 'Free daily limit reached — add your own OpenRouter key in Settings or try later';
  }
  if (status === '401' || status === '403') {
    return hasUserKey ? 'Your key was refused. Please check your OpenRouter key in Settings.' : 'Sign in to start chatting — it\'s free';
  }
  if (status === '503') return 'OpenRouter free mode is not configured yet — add your own OpenRouter key in Settings or try later';
  if (status === '404' && hasUserKey) {
    return 'No free model would answer for your account. Allow free models at openrouter.ai/settings/privacy, then try again.';
  }
  if (status === '400' || status === '413') return 'That message could not be sent. Try a shorter one or start a new chat.';
  return 'The free models did not answer just now. Please try again in a moment.';
};

export class OpenRouterService extends ChutesService {
  private readonly byoKey: string;
  /** Caps are looked up per provider: OpenRouter modality data comes from /models. */
  protected override readonly providerId = 'openrouter-free' as const;

  constructor(key = '') {
    // The platform key never exists on the client; the proxy owns it.
    super('internal');
    this.byoKey = (key || '').trim();
  }

  protected override get ownKeyOnly(): boolean {
    return Boolean(this.byoKey);
  }

  protected async proxyFetch(_targetUrl: string, body: unknown, call: ModelCallInfo, signal?: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(await authHeaders()) };
    if (this.byoKey) headers['X-OpenRouter-Key'] = this.byoKey;
    return this.loggedCall(call, () =>
      this.fetchWithRetry(PROXY_URL, {
        method: 'POST',
        headers,
        body: JSON.stringify({ body }),
        signal,
      })
    );
  }
}

export const getAppOpenRouterService = (settings: AppSettings): OpenRouterService =>
  new OpenRouterService(settings.provider === 'openrouter-byok' ? getOpenRouterKey() : '');

/**
 * Selected model, or the first allowlisted model when none is set (H5: a stale
 * saved id — delisted or paid — also falls back, and the caller saves it).
 */
export const resolveOpenRouterModel = async (
  settings: AppSettings
): Promise<{ model: string; stale: boolean }> => {
  const models = await fetchOpenRouterModels(settings.provider === 'openrouter-byok' ? getOpenRouterKey() : '');
  if (models.length === 0) throw new Error('No OpenRouter models available');
  const current = settings.openrouterModel;
  if (current && models.some((m) => m.id === current)) return { model: current, stale: false };
  return { model: models[0].id, stale: Boolean(current) };
};

/** The chosen model, then the fallbacks that are listed and can read what is attached. */
export const freeModelChain = async (
  settings: AppSettings,
  model: string,
  media?: 'vision' | 'audio' | 'video'
): Promise<string[]> => {
  const models = await fetchOpenRouterModels(settings.provider === 'openrouter-byok' ? getOpenRouterKey() : '');
  const usable = (id: string) => {
    const found = models.find((m) => m.id === id);
    if (!found) return false;
    const input = media === 'vision' ? 'image' : media;
    return !input || (found.inputModalities ?? []).includes(input);
  };
  return [model, ...FREE_FALLBACK_MODELS.filter((id) => id !== model && usable(id))];
};
