import { useCallback } from 'react';
import { AppSettings, BRAND_STUDIO_MODEL_ID, DEFAULT_CHAT_PROVIDER, DEFAULT_SYSTEM_PROMPT, Message, ContentPart, MediaItem, NORMAL_CHAT_APP_FEATURES_CONTEXT, BASE_SYSTEM_CONTEXT, RESPONSE_FORMAT_CONTEXT } from '../../../types';
import { createBrandStudioToolRuntime } from '../../../services/brandStudioToolRuntime';
import { KnowledgeBaseService } from '../../../services/knowledgeBase';
import { ApiRefusal, isInsufficientCredits } from '../../../services/apiErrors';
import { ChutesService } from '../../../services/chutes';
import { getAppOpenRouterService, resolveOpenRouterModel, describeOpenRouterError } from '../../../services/openrouter';
import { getModelCaps } from '../../../services/modelCaps';
import { getOpenRouterKey } from '../../../services/openrouterKey';
import { SupabaseService } from '../../../services/supabase';
import { FileAttachment } from '../../../types';

type SubscriptionTier = 'free' | 'basic' | 'plus' | 'pro';

export const useChatSendMessage = ({
  settings,
  onUpdateSettings,
  sessionId,
  isAuthenticated,
  userId,
  chatMode,
  brandToolsEnabled,
  subscriptionTier,
  isSearchEnabled,
  isKnowledgeEnabled,
  brandPromptText,
  knowledgeService,
  getToken,
  chutesService,
  supabaseService,
  refetchCredits,
  abortControllerRef,
  messages,
  setMessages,
  attachment,
  setAttachment,
  clearAttachment,
  setInputValue,
  setIsQuickToolsOpen,
  setIsLoading,
  setLoadingStatus,
}: {
  settings: AppSettings;
  onUpdateSettings?: (patch: Partial<AppSettings>) => void;
  sessionId: string;
  isAuthenticated: boolean;
  userId?: string | null;
  chatMode: 'chat' | 'brand';
  brandToolsEnabled: boolean;
  subscriptionTier: SubscriptionTier;
  isSearchEnabled: boolean;
  isKnowledgeEnabled: boolean;
  brandPromptText: string;
  knowledgeService: KnowledgeBaseService;
  getToken: () => Promise<string | null>;
  chutesService: ChutesService;
  supabaseService: SupabaseService;
  refetchCredits: () => void;
  abortControllerRef: React.MutableRefObject<AbortController | null>;
  messages: Message[];
  setMessages: React.Dispatch<React.SetStateAction<Message[]>>;
  attachment: FileAttachment | null;
  setAttachment: (v: FileAttachment | null) => void;
  clearAttachment: () => void;
  setInputValue: (v: string) => void;
  setIsQuickToolsOpen: (v: boolean) => void;
  setIsLoading: (v: boolean) => void;
  setLoadingStatus: (v: string | null) => void;
}) => {
  const handleStop = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
      setIsLoading(false);
      setLoadingStatus(null);
    }
  }, [abortControllerRef, setIsLoading, setLoadingStatus]);

  /**
   * `replaceFrom` (Retry and Edit) is the index of the message this one replaces. That message
   * and the ones after it are deleted once the answer is complete, and come back if it fails.
   */
  const handleSendMessage = useCallback(async (
    textInput: string,
    forcedAttachment?: FileAttachment | null,
    replaceFrom?: number,
    retried?: Message
  ) => {
    const activeAttachment = forcedAttachment !== undefined ? forcedAttachment : attachment;

    if (!textInput.trim() && !activeAttachment) return;
    setIsQuickToolsOpen(false);

    // Kept on a failure notice, so that its Retry re-asks this and nothing else.
    const retryOf = (from?: number) => ({ text: textInput, attachment: activeAttachment ?? null, from });
    const target = replaceFrom !== undefined ? messages[replaceFrom]?.timestamp : undefined;

    const brandChatModelId = settings.brandModel || BRAND_STUDIO_MODEL_ID;
    // Brand studio tooling is Chutes-only; chat picks the configured provider.
    const provider = chatMode === 'brand' ? 'chutes' : (settings.provider ?? DEFAULT_CHAT_PROVIDER);

    let activeModel: string;
    if (provider === 'chutes') {
      activeModel = chatMode === 'brand' ? brandChatModelId : settings.model;
    } else {
      try {
        const resolved = await resolveOpenRouterModel(settings);
        activeModel = resolved.model;
        // H5: a saved id that left the allowlist is replaced and saved once.
        if (resolved.stale) onUpdateSettings?.({ openrouterModel: activeModel });
      } catch {
        setMessages(prev => [...prev.filter(m => !m.isError), { role: 'system', content: 'Error: no OpenRouter models available right now — try again in a moment.', isError: true, retry: retryOf(target) }]);
        return;
      }
    }

    // I3: block at send time too — never charge for, or send, media the target
    // model cannot read. The attach UI already warned.
    const caps = getModelCaps(provider, activeModel);
    const mediaKind = activeAttachment?.type;
    const unsupportedMedia =
      (mediaKind === 'image' && !caps.vision) ||
      (mediaKind === 'audio' && !caps.audio) ||
      (mediaKind === 'video' && !caps.video);
    if (unsupportedMedia) {
      const notice = mediaKind === 'image'
        ? "This model can't see images — pick a model marked Vision."
        : `This model can't take ${mediaKind} input — pick another model.`;
      setMessages(prev => [...prev.filter(m => !m.isError), { role: 'system', content: `Error: ${notice}`, isError: true, retry: retryOf(target) }]);
      return;
    }
    // "BYO" means a key is actually saved — otherwise the request uses the server key.
    const byoActive = provider === 'openrouter-byok' && Boolean(getOpenRouterKey());

    let userContent: string | ContentPart[] = textInput;

    if (activeAttachment) {
      if (activeAttachment.type === 'image') {
        userContent = [
          { type: 'text', text: textInput || "Describe this image." },
          { type: 'image_url', image_url: { url: activeAttachment.data } }
        ];
      } else if (activeAttachment.type === 'video') {
        userContent = [
          { type: 'text', text: textInput || "Describe this video." },
          { type: 'video_url', video_url: { url: activeAttachment.data } }
        ];
      } else if (activeAttachment.type === 'audio') {
        userContent = [
          { type: 'text', text: textInput || "Transcribe or describe this audio." },
          { type: 'audio_url', audio_url: { url: activeAttachment.data } }
        ];
      } else {
        userContent = `${textInput}\n\n[Attached File: ${activeAttachment.name}]\n\`\`\`\n${activeAttachment.data}\n\`\`\``;
      }
    }

    const userMsg: Message = {
      role: 'user',
      content: userContent,
      id: Date.now().toString(),
      timestamp: Date.now(),
      model: activeModel
    };

    const replacing = replaceFrom !== undefined;
    // A fresh send supersedes previous notices, including a refused draft sent again.
    const shown = messages.filter(m => !m.isError && m !== retried);
    const currentHistory = replacing ? messages.slice(0, replaceFrom).filter(m => !m.isError) : shown;

    setMessages([...currentHistory, userMsg]);
    // Retry and Edit bring their own content, so a draft in the box stays there.
    if (forcedAttachment === undefined) {
      setInputValue('');
      clearAttachment();
    }
    setIsLoading(true);

    const controller = new AbortController();
    abortControllerRef.current = controller;
    const { signal } = controller;

    // Saves the question, and deletes the messages it replaces. Runs once, and only after the
    // server has taken the message, because the server charges for it and may refuse.
    let saved: Promise<void> | null = null;
    const saveQuestion = (): Promise<void> => {
      saved ??= (async () => {
        if (!isAuthenticated || !userId) return;
        try {
          const cutoff = replacing ? messages[replaceFrom]?.timestamp : undefined;
          if (cutoff) await supabaseService.deleteMessagesAfter(sessionId, cutoff - 1);
          const dbId = await supabaseService.saveMessage(userMsg, sessionId, userId);
          if (dbId) {
            setMessages(prev => prev.map(m => (m.id === userMsg.id ? { ...m, id: dbId } : m)));
          }
        } catch {
          void 0;
        }
      })();
      return saved;
    };

    // Hoisted so the abort/error branches address the exact bubble (H7 + Stop).
    const assistantMsg: Message = {
      role: 'assistant',
      content: '',
      thinking: undefined,
      id: (Date.now() + 1).toString(),
      timestamp: Date.now() + 1,
      model: activeModel
    };

    let fullResponse = '';
    let fullThinking = '';
    const generated: MediaItem[] = [];
    // The chat on screen may change before the stream or question write finishes.
    const saveAnswer = async (partial: boolean) => {
      await saveQuestion();
      if (!isAuthenticated || !userId) return;
      const answer: Message = {
        ...assistantMsg,
        content: fullResponse,
        thinking: fullThinking || undefined,
        media: generated.length ? generated : undefined
      };
      try {
        const dbId = await supabaseService.saveMessage(answer, sessionId, userId, partial);
        if (dbId) {
          setMessages(prev => prev.map(m => (m.id === assistantMsg.id ? { ...m, id: dbId } : m)));
        }
      } catch {
        void 0;
      }
    };

    try {
      setMessages(prev => [...prev, assistantMsg]);

      let answered = false;

      const providerKey = settings.searchProvider === 'brave'
        ? (settings.braveApiKey || '')
        : (settings.tavilyApiKey || '');
      const searchConfig = {
        enabled: isSearchEnabled,
        // BYOK key only; platform search keys live server-side and are injected
        // by the /api/search proxy.
        'apiKey': providerKey,
        provider: settings.searchProvider
      };

      const baseStats = `Current Date: ${new Date().toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'short' })}`;

      const searchContext = isSearchEnabled
        ? "You have access to a web search tool. Use it if the user asks about current events, news, or requires real-time information. You should proactively search if the answer requires external knowledge."
        : "";

      const userPrompt = settings.systemPrompt || DEFAULT_SYSTEM_PROMPT;

      const brandToolsAllowed =
        chatMode === 'brand' &&
        brandToolsEnabled &&
        (subscriptionTier === 'plus' || subscriptionTier === 'pro') &&
        Boolean(isAuthenticated && userId);

      const brandWrapper = `MODE: BRAND_STUDIO\nTOOLS_ENABLED: ${brandToolsAllowed ? 'true' : 'false'}\n\nIf TOOLS_ENABLED is true, you may call:\n- generate_image({prompt, aspectRatio?}) to generate a marketing image now.\n- edit_image({prompt, image_b64, aspectRatio?}) to edit an uploaded image now.\nOnly call tools when the user explicitly asks to generate/edit now. If TOOLS_ENABLED is false, provide prompts and step-by-step UI instructions only.`;

      let finalSystemPrompt =
        chatMode === 'brand'
          ? `${brandWrapper}\n\n${BASE_SYSTEM_CONTEXT}\n${searchContext}\n${baseStats}\n\n${brandPromptText || ''}`
          : `${BASE_SYSTEM_CONTEXT}\n${searchContext}\n${baseStats}\n\n${NORMAL_CHAT_APP_FEATURES_CONTEXT}`;

      if (isKnowledgeEnabled && isAuthenticated && userId) {
        try {
          setLoadingStatus('Searching knowledge base...');
          const userQuery = typeof userContent === 'string' ? userContent : textInput;
          const token = await getToken();
          const relevantChunks = await knowledgeService.searchKnowledge(userQuery, userId, token || '', 5, 0.6);

          if (relevantChunks.length > 0) {
            const ragContext = knowledgeService.buildRAGContext(relevantChunks);
            finalSystemPrompt += `\n\nKNOWLEDGE BASE CONTEXT:\n${ragContext}`;
            setLoadingStatus(`Found ${relevantChunks.length} relevant documents`);
          }
        } catch (e) {
          void e;
        }
      }

      finalSystemPrompt += `\n\nUser Instructions:\n${userPrompt}`;
      finalSystemPrompt += `\n\n${RESPONSE_FORMAT_CONTEXT}`;

      const toolRuntime = brandToolsAllowed
        ? createBrandStudioToolRuntime({
          chutesService,
          supabaseService,
          subscriptionTier,
          userId,
          sessionId
        })
        : null;

      const chatService = provider === 'chutes' ? chutesService : getAppOpenRouterService(settings);
      signal.throwIfAborted();
      const stream = chatService.streamChat(
        [...currentHistory, userMsg],
        finalSystemPrompt,
        activeModel,
        searchConfig,
        toolRuntime ? { executeTool: toolRuntime.executeTool } : null,
        null,
        (status) => setLoadingStatus(status),
        signal,
        // Repeat-query cache (spec §3 lane B) is opt-in: only the normal send
        // path. Retry/edit is a deliberate re-roll that must hit the model again,
        // never the cache.
        { cacheEligible: !replacing }
      );

      for await (const chunk of stream) {
        signal.throwIfAborted();
        if (chunk.type === 'content' || chunk.type === 'thinking' || chunk.type === 'tool_result') {
          answered = true;
          // A Retry or Edit waits for the whole answer, because saving deletes the old messages.
          if (!replacing) void saveQuestion();
        }
        if (chunk.type === 'thinking') {
          fullThinking += chunk.text;
          setMessages(prev =>
            prev.map(msg => msg.id === assistantMsg.id ? { ...msg, thinking: fullThinking } : msg)
          );
        } else if (chunk.type === 'content') {
          fullResponse += chunk.text;
          setMessages(prev =>
            prev.map(msg => msg.id === assistantMsg.id ? { ...msg, content: fullResponse } : msg)
          );
        } else if (chunk.type === 'sources') {
          setMessages(prev =>
            prev.map(msg => msg.id === assistantMsg.id ? { ...msg, sources: chunk.sources } : msg)
          );
        } else if (chunk.type === 'tool_result') {
          const result: Record<string, unknown> = (chunk as Record<string, unknown>).result as Record<string, unknown>;
          if (result?.type === 'image') {
            const media: MediaItem = {
              id: (result.mediaItemId as string) || `${Date.now()}`,
              type: 'image',
              url: result.url as string,
              prompt: (result.prompt as string) || '',
              createdAt: Date.now(),
              sessionId
            };
            generated.push(media);
            setMessages(prev =>
              prev.map(msg => msg.id === assistantMsg.id ? { ...msg, media: [...(msg.media || []), media] } : msg)
            );
          } else if (result?.type === 'error') {
            fullResponse += `\n\n${(result.message as string)}`;
            setMessages(prev =>
              prev.map(msg => msg.id === assistantMsg.id ? { ...msg, content: fullResponse } : msg)
            );
          }
        } else if (chunk.type === 'done') {
          break;
        }
      }

      // A cancelled reader can finish normally, without an AbortError.
      signal.throwIfAborted();
      if (!answered) throw new Error('The model returned no answer — try again.');
      await saveAnswer(false);
    } catch (error: unknown) {
      // Our server refused before calling the model, so nothing was sent.
      const refused = error instanceof ApiRefusal;
      const stopped = signal.aborted || (error instanceof Error && error.name === 'AbortError');
      // What arrived before a Stop or a lost connection is kept, unless a Retry or Edit still has
      // an old answer to protect.
      const keepPartial = !refused && Boolean(fullResponse.trim() || generated.length)
        && !(replacing && messages.slice(replaceFrom).some(m => m.role === 'assistant' && !m.isError));
      // Put back what was there: the messages a Retry or Edit was going to replace, or the draft.
      const restore = !keepPartial && (refused || replacing || (stopped && !!retried)) && !saved;
      // Only while this message is on screen: the user may have opened another chat.
      const previous = (current: Message[]) => (current.some(m => m.id === userMsg.id) ? shown : current);
      if (!restore) void saveQuestion();
      else if (!replacing && forcedAttachment === undefined) {
        setInputValue(textInput);
        setAttachment(activeAttachment);
      }

      if (restore && (stopped || isInsufficientCredits(error))) {
        // Keep the original retry payload until the request actually succeeds.
        // Earlier notices come back too: one may hold the only copy of a refused edit.
        setMessages(current => (current.some(m => m.id === userMsg.id) ? messages : current));
        if (!stopped) alert('Insufficient credits. Add more credits to continue — or add your own OpenRouter key in Settings to chat free.');
      } else if (stopped) {
        // Stop keeps what already streamed; an empty bubble is removed.
        setMessages(prev => prev.flatMap(msg => {
          if (msg.id !== assistantMsg.id) return [msg];
          if (msg.media?.length && !fullResponse.trim()) return [msg];
          return typeof msg.content === 'string' && msg.content.trim()
            ? [{ ...msg, content: `${msg.content} [Stopped]` }]
            : [];
        }));
        if (keepPartial) await saveAnswer(true);
      } else {
        const rawError = provider === 'chutes' || refused
          ? (error as Error).message
          : describeOpenRouterError(error, byoActive);
        // Any 401/403 from /api/* in the chat path is a session problem: the
        // raw text never reaches the user (F4).
        const errorText = /LLM Error: 40[13]/.test(rawError) ? 'Sign in to start chatting — it\'s free' : rawError;
        // isError keeps the notice in the UI only — toProviderMessages drops it,
        // and the empty assistant placeholder is removed so the next request is clean.
        const errorMsg: Message = {
          role: 'system',
          content: `Error: ${errorText}`,
          isError: true,
          retry: retryOf(restore ? target : userMsg.timestamp),
        };
        setMessages(prev => [...(restore ? previous(prev) : prev.filter(m => keepPartial || m.id !== assistantMsg.id)), errorMsg]);
        if (keepPartial) await saveAnswer(true);
      }
    } finally {
      refetchCredits();
      if (abortControllerRef.current === controller) {
        setIsLoading(false);
        setLoadingStatus(null);
        abortControllerRef.current = null;
      }
    }
  }, [
    attachment,
    brandPromptText,
    brandToolsEnabled,
    chatMode,
    chutesService,
    clearAttachment,
    getToken,
    isAuthenticated,
    isKnowledgeEnabled,
    isSearchEnabled,
    knowledgeService,
    messages,
    refetchCredits,
    sessionId,
    setAttachment,
    setInputValue,
    setIsLoading,
    setIsQuickToolsOpen,
    setLoadingStatus,
    setMessages,
    settings,
    subscriptionTier,
    supabaseService,
    userId,
    abortControllerRef,
  ]);

  return { handleSendMessage, handleStop };
};