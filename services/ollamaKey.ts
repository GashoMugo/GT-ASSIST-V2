/**
 * The person's own Ollama key. Same contract as openrouterKey.ts: it lives only
 * in this browser's localStorage, under the signed-in person's id, and travels only as the `X-Ollama-Key` header
 * on the person's own requests to /api/ollama.
 */

import { ownedKeyName } from './keyOwner';

export const OLLAMA_KEY_STORAGE = 'ollama_api_key';

/** localStorage when present (browser). Tests stub globalThis.localStorage. */
const store = (): Storage | null => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
};

export const getOllamaKey = (): string => {
  const name = ownedKeyName(OLLAMA_KEY_STORAGE);
  return (name && store()?.getItem(name)?.trim()) || '';
};

export const setOllamaKey = (key: string): void => {
  const name = ownedKeyName(OLLAMA_KEY_STORAGE);
  if (!name) return;
  const trimmed = (key || '').trim();
  if (trimmed) store()?.setItem(name, trimmed);
  else store()?.removeItem(name);
};
