/**
 * What a chat may use that runs on our keys. While it runs on the person's own
 * AI key, search, voice and saved documents work only with their own key.
 */
import { AppSettings, DEFAULT_CHAT_PROVIDER } from '../types';

export const platformUse = (
  settings: AppSettings,
  chatMode: 'chat' | 'brand',
  platformSearch: { tavily: boolean; brave: boolean }
) => {
  const provider = settings.provider ?? DEFAULT_CHAT_PROVIDER;
  const ownAiKey = chatMode !== 'brand' && (provider === 'openrouter-byok' || provider === 'ollama-byok');

  const search = settings.searchProvider;
  const known = search === 'tavily' || search === 'brave';
  const ownSearchKey = ((search === 'brave' ? settings.braveApiKey : settings.tavilyApiKey) || '').trim();
  const canSearch = known && Boolean(ownSearchKey || (!ownAiKey && platformSearch[search]));

  // Voice and document search go through the Chutes route.
  const helperKey = (settings.apiKey || '').trim();
  const canUseHelpers = !ownAiKey || Boolean(helperKey && helperKey !== 'internal');

  const off = [!canSearch && 'web search', !canUseHelpers && 'voice', !canUseHelpers && 'saved documents'].filter(Boolean) as string[];
  const list = off.length > 1 ? `${off.slice(0, -1).join(', ')} and ${off[off.length - 1]}` : off[0];
  const notice = ownAiKey && list ? `On your own AI key, ${list} ${off.length > 1 ? 'are' : 'is'} off.` : null;

  return { ownAiKey, canSearch, canUseHelpers, notice };
};
