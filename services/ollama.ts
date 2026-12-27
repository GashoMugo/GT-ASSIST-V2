/**
 * Ollama cloud chat client, own key only. Reuses the Chutes streaming path like
 * services/openrouter.ts and swaps the proxy endpoint and auth header.
 */

import { ChutesService } from './chutes';
import { authHeaders } from './authToken';
import { getOllamaKey } from './ollamaKey';
import type { ModelCallMode } from './modelCallLog';

const PROXY_URL = '/api/ollama';

type ModelCallInfo = { mode: ModelCallMode; model: string; prompt: string };

let modelsCache: string[] | null = null;

export const fetchOllamaModels = async (): Promise<string[]> => {
  if (modelsCache) return modelsCache;
  const res = await fetch(`${PROXY_URL}?action=models`, { headers: await authHeaders() });
  if (!res.ok) throw new Error('Ollama model list is not available right now');
  const data = (await res.json()) as { models?: Array<{ id: string }> };
  const ids = (data.models ?? []).map((m) => m.id);
  if (ids.length) modelsCache = ids;
  return ids;
};

/** Checks the key with a free balance lookup. Nothing is stored on the server. */
export const testOllamaKey = async (key: string): Promise<{ valid: boolean; message: string }> => {
  let data: { valid?: boolean; error?: string; credit_usd?: number | null };
  try {
    const headers = { ...(await authHeaders()), 'X-Ollama-Key': key.trim() };
    const res = await fetch(`${PROXY_URL}?action=test-key`, { headers });
    if (res.status === 401) return { valid: false, message: 'Please sign in again to test your key.' };
    data = (await res.json()) as typeof data;
  } catch {
    return { valid: false, message: 'Could not reach the server. Please try again.' };
  }
  if (!data.valid) {
    return {
      valid: false,
      message: data.error === 'Key rejected'
        ? 'Ollama refused this key. Copy it again and retry.'
        : 'The key could not be checked just now. Please try again.',
    };
  }
  if (typeof data.credit_usd !== 'number') return { valid: true, message: 'The key works.' };
  return {
    valid: true,
    message: data.credit_usd > 0
      ? `The key works. Credit left: $${data.credit_usd.toFixed(2)}.`
      : 'The key works, but the account has no credit yet.',
  };
};

/** One plain sentence for every failure. Raw provider text never reaches the chat. */
export const describeOllamaError = (error: unknown): string => {
  const raw = error instanceof Error ? error.message : String(error);
  const status = /LLM Error: (\d{3})/.exec(raw)?.[1];
  if (status === '401') return 'Please sign in again to keep chatting.';
  if (status === '403') return 'Your Ollama key was refused. Please check it in Settings.';
  if (status === '402') return 'Your Ollama account has no credit left. Add credit at ollama.com/settings and try again.';
  if (status === '404') return 'Ollama does not offer this model now. Please pick another one.';
  if (status === '429') return 'Ollama says you have reached its limit. Please try again shortly.';
  return 'Ollama did not answer just now. Please try again in a moment.';
};

export class OllamaService extends ChutesService {
  private readonly ownKey: string;
  protected override readonly providerId = 'ollama-byok' as const;

  constructor(key: string = getOllamaKey()) {
    super('internal');
    this.ownKey = key.trim();
  }

  protected override get ownKeyOnly(): boolean {
    return true;
  }

  protected async proxyFetch(_targetUrl: string, body: unknown, call: ModelCallInfo, signal?: AbortSignal): Promise<Response> {
    const headers = { 'Content-Type': 'application/json', ...(await authHeaders()), 'X-Ollama-Key': this.ownKey };
    return this.loggedCall(call, () =>
      this.fetchWithRetry(PROXY_URL, { method: 'POST', headers, body: JSON.stringify({ body }), signal })
    );
  }
}
