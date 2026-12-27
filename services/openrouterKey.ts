/**
 * Bring-your-own OpenRouter key storage.
 *
 * Contract (spec 2026-11-27): the key lives ONLY in this browser's
 * localStorage, under the signed-in person's id. It is never sent to our servers except per request in the
 * `X-OpenRouter-Key` header, and is never written to Supabase, modelCallLog,
 * a URL, or an error message.
 *
 * No browser-only imports, so the smoke test can bundle it standalone.
 */

import { ownedKeyName } from './keyOwner';

export { setKeyOwner } from './keyOwner';

export const OPENROUTER_KEY_STORAGE = 'openrouter_api_key';

/** localStorage when present (browser). Tests stub globalThis.localStorage. */
const store = (): Storage | null => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
};

/**
 * This person's storage name. A key saved before names carried a user id is
 * moved to the first signed-in person who reads it.
 */
const ownName = (): string | null => {
  const storage = store();
  const name = ownedKeyName(OPENROUTER_KEY_STORAGE);
  if (!storage || !name) return null;
  const unnamed = storage.getItem(OPENROUTER_KEY_STORAGE);
  if (unnamed !== null) {
    if (!storage.getItem(name)) storage.setItem(name, unnamed);
    storage.removeItem(OPENROUTER_KEY_STORAGE);
  }
  return name;
};

export const getOpenRouterKey = (): string => {
  const name = ownName();
  return (name && store()?.getItem(name)?.trim()) || '';
};

export const setOpenRouterKey = (key: string): void => {
  const name = ownName();
  if (!name) return;
  const trimmed = (key || '').trim();
  if (trimmed) store()?.setItem(name, trimmed);
  else store()?.removeItem(name);
};

export const clearOpenRouterKey = (): void => setOpenRouterKey('');

/** `sk-or-v1-…1234` — enough to recognise the key, never enough to use it. */
export const maskOpenRouterKey = (key: string): string => {
  const trimmed = (key || '').trim();
  if (!trimmed) return '';
  if (trimmed.length <= 12) return '••••';
  return `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}`;
};
