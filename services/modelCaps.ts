/**
 * Per-model capabilities and the ONE place chat history is shaped for a model.
 *
 * Both providers (Chutes and OpenRouter) share ChutesService.streamChatCore, so
 * every outgoing `messages` array is built here. A chat can hold images from an
 * earlier vision model; sending those parts to a text-only model is a hard 400.
 * The stored conversation is NEVER modified — media stays in the UI/history and
 * switching back to a vision model re-sends it.
 */

import { AVAILABLE_MODELS, ChatProvider, ContentPart, Message } from '../types';

export type ModelCaps = {
  vision: boolean;
  tools: boolean;
  audio: boolean;
  video: boolean;
  contextLength: number;
};

/** Unknown ids get no capabilities: strips media and tools rather than 400s. */
export const UNKNOWN_CAPS: ModelCaps = Object.freeze({
  vision: false,
  tools: false,
  audio: false,
  video: false,
  contextLength: 0,
});

/** Media is only worth re-sending on the most recent user turns (body size cap). */
const MEDIA_TURNS_KEPT = 2;

const registry = new Map<string, ModelCaps>();
/** Ids of the last OpenRouter list, in picker order (first vision fallback). */
let openRouterModelIds: string[] = [];

const capKey = (provider: string, modelId: string) => `${provider}:${modelId}`;

export const registerModelCaps = (provider: ChatProvider, modelId: string, caps: Partial<ModelCaps>): void => {
  registry.set(capKey(provider, modelId), { ...UNKNOWN_CAPS, ...caps });
};

export const registerOpenRouterModelIds = (ids: string[]): void => {
  openRouterModelIds = ids;
};

export const getModelCaps = (provider: ChatProvider, modelId: string): ModelCaps => {
  const known = registry.get(capKey(provider, modelId));
  if (known) return known;
  if (provider === 'chutes') {
    const model = AVAILABLE_MODELS.find((m) => m.id === modelId);
    if (model) {
      return {
        vision: Boolean(model.supportsVision),
        // Chutes chat models all expose OpenAI-style function calling.
        tools: model.tools !== false,
        audio: Boolean(model.audio),
        video: Boolean(model.video),
        contextLength: model.contextLength ?? 0,
      };
    }
  }
  return UNKNOWN_CAPS;
};

/** First model of the provider that accepts images (the "switch to vision" target). */
export const firstVisionModel = (provider: ChatProvider): string | null => {
  if (provider === 'chutes') {
    return AVAILABLE_MODELS.find((m) => m.supportsVision && !m.disabled)?.id ?? null;
  }
  return openRouterModelIds.find((id) => getModelCaps(provider, id).vision) ?? null;
};

const isEmptyAssistant = (m: Message): boolean => {
  if (m.role !== 'assistant') return false;
  const empty =
    m.content === '' ||
    m.content === null ||
    (Array.isArray(m.content) && m.content.every((p) => p.type === 'text' && !p.text));
  return empty && !m.tool_calls?.length;
};

const hasMedia = (m: Message): boolean =>
  Array.isArray(m.content) && m.content.some((p) => p.type !== 'text');

const placeholder = (kind: 'image' | 'audio' | 'video', reason: 'model' | 'older'): string =>
  reason === 'model'
    ? `[${kind === 'image' ? 'Image' : kind === 'audio' ? 'Audio' : 'Video'} shared earlier: not visible to this model]`
    : `[${kind === 'image' ? 'Image' : kind === 'audio' ? 'Audio' : 'Video'} shared earlier: omitted to keep the request small]`;

/** Media part the target model can actually accept, or null to downgrade to text. */
const mediaPart = (
  part: ContentPart,
  caps: ModelCaps,
  keepMedia: boolean
): Record<string, unknown> | null => {
  const allowed =
    (part.type === 'image_url' && caps.vision) ||
    (part.type === 'audio_url' && caps.audio) ||
    (part.type === 'video_url' && caps.video);
  if (!allowed) return null;
  if (!keepMedia) return null;
  return part as unknown as Record<string, unknown>;
};

const shapeContent = (m: Message, caps: ModelCaps, keepMedia: boolean): unknown => {
  if (typeof m.content === 'string') return m.content;
  if (!Array.isArray(m.content)) return '';
  const parts: Array<Record<string, unknown>> = [];
  for (const part of m.content) {
    if (part.type === 'text') {
      if (part.text) parts.push({ type: 'text', text: part.text });
      continue;
    }
    const kept = mediaPart(part, caps, keepMedia);
    if (kept) {
      parts.push(kept);
      continue;
    }
    const kind = part.type === 'image_url' ? 'image' : part.type === 'audio_url' ? 'audio' : 'video';
    const supported = kind === 'image' ? caps.vision : kind === 'audio' ? caps.audio : caps.video;
    parts.push({ type: 'text', text: placeholder(kind, supported ? 'older' : 'model') });
  }
  if (parts.length === 0) return '';
  // A lone text part can stay a plain string: some providers reject text-only arrays.
  if (parts.length === 1 && parts[0].type === 'text') return parts[0].text;
  return parts;
};

/**
 * Whitelisted, capability-shaped messages for one provider call (spec I5/H4/H7).
 * - drops UI-only error messages (`isError`) and empty assistant placeholders
 * - keeps media on the last MEDIA_TURNS_KEPT user turns only
 * - downgrades media the target cannot read to a text placeholder
 */
export const toProviderMessages = (
  messages: Message[],
  caps: ModelCaps
): Array<Record<string, unknown>> => {
  // A target without function calling must not receive tool messages or
  // tool_calls — strict providers 400 on them when a chat switches model.
  const source = caps.tools
    ? messages
    : messages.filter((m) => m.role !== 'tool' && !m.tool_calls?.length);
  const kept = source.filter((m) => !m.isError && !isEmptyAssistant(m));

  const keepMedia = new Set<number>();
  let mediaTurns = MEDIA_TURNS_KEPT;
  for (let i = kept.length - 1; i >= 0 && mediaTurns > 0; i -= 1) {
    if (kept[i].role === 'user' && hasMedia(kept[i])) {
      keepMedia.add(i);
      mediaTurns -= 1;
    }
  }

  return kept.map((m, i) => {
    // Explicit whitelist: UI-only fields (id, thinking, sources, media, model…) never ship.
    const out: Record<string, unknown> = {
      role: m.role,
      content: shapeContent(m, caps, keepMedia.has(i)),
    };
    if (m.tool_calls?.length) out.tool_calls = m.tool_calls;
    if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
    if (m.name) out.name = m.name;
    return out;
  });
};

const estimateTokens = (value: unknown): number => Math.ceil(JSON.stringify(value).length / 4);

/**
 * Drop the oldest whole turns until the history fits `contextLength` (H8).
 * Cuts only at a `user` boundary so a tool message never loses its tool_calls.
 */
export const trimToContext = (
  messages: Array<Record<string, unknown>>,
  contextLength: number,
  reserve: number
): Array<Record<string, unknown>> => {
  if (!contextLength) return messages;
  const budget = Math.max(1000, contextLength - reserve);
  let total = messages.reduce((n, m) => n + estimateTokens(m), 0);
  let start = 0;
  while (total > budget) {
    let cut = -1;
    for (let i = start + 1; i < messages.length; i += 1) {
      if (messages[i].role === 'user') {
        cut = i;
        break;
      }
    }
    if (cut === -1) break;
    for (let i = start; i < cut; i += 1) total -= estimateTokens(messages[i]);
    start = cut;
  }
  return start ? messages.slice(start) : messages;
};
