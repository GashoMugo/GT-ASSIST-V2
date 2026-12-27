import { useCallback } from 'react';
import { AppSettings, BRAND_STUDIO_MODEL_ID, DEFAULT_CHAT_PROVIDER, DEFAULT_SYSTEM_PROMPT, DEFAULT_OLLAMA_MODEL, isOpenRouterProvider, Message, ContentPart, MediaItem, NORMAL_CHAT_APP_FEATURES_CONTEXT, BASE_SYSTEM_CONTEXT, RESPONSE_FORMAT_CONTEXT } from '../../../types';
import { createBrandStudioToolRuntime } from '../../../services/brandStudioToolRuntime';
import { KnowledgeBaseService } from '../../../services/knowledgeBase';
import { chatCharge } from '../../../services/creditCosts';
import { ChutesService } from '../../../services/chutes';
import { getAppOpenRouterService, resolveOpenRouterModel, describeOpenRouterError, freeModelChain } from '../../../services/openrouter';
import { getModelCaps } from '../../../services/modelCaps';
import { getOpenRouterKey } from '../../../services/openrouterKey';
import { OllamaService, describeOllamaError } from '../../../services/ollama';
import { getOllamaKey } from '../../../services/ollamaKey';
import { streamWithFallback } from '../../../services/chatFallback';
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

  const handleSendMessage = useCallback(async (
    textInput: string,
    forcedAttachment?: FileAttachment | null,
    historyOverride?: Message[]
  ) => {
    const activeAttachment = forcedAttachment !== undefined ? forcedAttachment : attachment;

    if (!textInput.trim() && !activeAttachment) return;
    setIsQuickToolsOpen(false);

    const brandChatModelId = settings.brandModel || BRAND_STUDIO_MODEL_ID;
    // Brand studio tooling is Chutes-only; chat picks the configured provider.
    const provider = chatMode === 'brand' ? 'chutes' : (settings.provider ?? DEFAULT_CHAT_PROVIDER);

    let activeModel: string;
    if (provider === 'chutes') {
      activeModel = chatMode === 'brand' ? brandChatModelId : settings.model;
    } else if (
      (provider === 'ollama-byok' && !getOllamaKey()) ||
      (provider === 'openrouter-byok' && !getOpenRouterKey())
    ) {
      // "My own key" never falls through to ours.
      const name = provider === 'ollama-byok' ? 'Ollama' : 'OpenRouter';
      setMessages(prev => [...prev, { role: 'system', content: `Error: add your ${name} key in Settings first, or pick another provider.`, isError: true }]);
      return;
    } else if (provider === 'ollama-byok') {
      activeModel = settings.ollamaModel || DEFAULT_OLLAMA_MODEL;
    } else {
      try {
        const resolved = await resolveOpenRouterModel(settings);
        activeModel = resolved.model;
        // H5: a saved id that left the allowlist is replaced and saved once.
        if (resolved.stale) onUpdateSettings?.({ openrouterModel: activeModel });
      } catch {
        setMessages(prev => [...prev, { role: 'system', content: 'Error: no OpenRouter models available right now — try again in a moment.' }]);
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
      setMessages(prev => [...prev, { role: 'system', content: `Error: ${notice}`, isError: true }]);
      return;
    }
    // Chutes and OpenRouter Free both run on GashoTech's keys and bill the
    // normal chat cost; a BYO OpenRouter key bills nothing (F3). "BYO" means a
    // key is actually saved — otherwise the request uses the server key.
    const byoActive = provider === 'ollama-byok' || (provider === 'openrouter-byok' && Boolean(getOpenRouterKey()));
    const { amount: cost, label: creditLabel } = chatCharge(provider, activeModel, byoActive);
    const charging = cost > 0;

    if (charging && isAuthenticated && userId) {
      try {
        await supabaseService.useCredits(userId, cost, 'chat', creditLabel, sessionId);
        refetchCredits();
      } catch (error: unknown) {
        alert('Insufficient credits. Add more credits to continue — or add your own OpenRouter key in Settings to chat free.');
        return;
      }
    } else if (charging) {
      const guestCredits = parseInt(localStorage.getItem('chutes_guest_credits') || '10');
      if (guestCredits < cost) {
        alert('You\'ve used your free guest credits. Sign in to get 10 free credits and continue using the assistant.');
        return;
      }
      localStorage.setItem('chutes_guest_credits', (guestCredits - cost).toString());
    }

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

    const currentHistory = historyOverride || messages;

    setMessages([...currentHistory, userMsg]);
    setInputValue('');
    if (forcedAttachment === undefined) clearAttachment();
    setIsLoading(true);

    abortControllerRef.current = new AbortController();

    if (isAuthenticated && userId) {
      try {
        const dbId = await supabaseService.saveMessage(userMsg, sessionId, userId);
        if (dbId) {
          setMessages(prev => prev.map(m => (m.id === userMsg.id ? { ...m, id: dbId } : m)));
        }
      } catch {
        void 0;
      }
    }

    // Hoisted so the abort/error branches address the exact bubble (H7 + Stop).
    const assistantMsg: Message = {
      role: 'assistant',
      content: '',
      thinking: undefined,
      id: (Date.now() + 1).toString(),
      timestamp: Date.now() + 1,
      model: activeModel
    };

    try {
      setMessages(prev => [...prev, assistantMsg]);

      let fullResponse = '';
      let fullThinking = '';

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

      const chatService = provider === 'chutes'
        ? chutesService
        : provider === 'ollama-byok' ? new OllamaService() : getAppOpenRouterService(settings);
      const send = (model: string, signal: AbortSignal, onStatus: (status: string | null) => void) =>
        chatService.streamChat(
          [...currentHistory, userMsg],
          finalSystemPrompt,
          model,
          searchConfig,
          toolRuntime ? { executeTool: toolRuntime.executeTool } : null,
          null,
          onStatus,
          signal,
          // Repeat-query cache (spec §3 lane B) is opt-in: only the normal send
          // path. A historyOverride means retry/edit — a deliberate re-roll that
          // must hit the model again, never the cache.
          { cacheEligible: historyOverride === undefined }
        );
      const media = mediaKind === 'image' ? 'vision' : mediaKind === 'audio' || mediaKind === 'video' ? mediaKind : undefined;
      const stream = provider === 'chutes'
        ? send(activeModel, abortControllerRef.current.signal, setLoadingStatus)
        : streamWithFallback(
          isOpenRouterProvider(provider) ? await freeModelChain(settings, activeModel, media) : [activeModel],
          send,
          {
            signal: abortControllerRef.current.signal,
            onStatus: setLoadingStatus,
            // The bubble shows the model that really answered.
            onSwitch: (model) => {
              assistantMsg.model = model;
              setMessages(prev => prev.map(msg => msg.id === assistantMsg.id ? { ...msg, model } : msg));
            },
            // One own-key model has nothing to hand over to, so it may take longer.
            ...(provider === 'ollama-byok' ? { timeoutMs: 55_000 } : {}),
          }
        );

      for await (const chunk of stream) {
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
          setIsLoading(false);
          setLoadingStatus(null);
          abortControllerRef.current = null;
          break;
        }
      }

      assistantMsg.content = fullResponse;
      assistantMsg.thinking = fullThinking || undefined;

      if (isAuthenticated && userId) {
        try {
          const dbId = await supabaseService.saveMessage(assistantMsg, sessionId, userId);
          if (dbId) {
            setMessages(prev => prev.map(m => (m.id === assistantMsg.id ? { ...m, id: dbId } : m)));
          }
        } catch {
          void 0;
        }
      }
    } catch (error: unknown) {
      if (error instanceof Error && error.name === 'AbortError') {
        // Stop keeps what already streamed; an empty bubble is removed.
        setMessages(prev => prev.flatMap(msg => {
          if (msg.id !== assistantMsg.id) return [msg];
          return typeof msg.content === 'string' && msg.content.trim()
            ? [{ ...msg, content: `${msg.content} [Stopped]` }]
            : [];
        }));
      } else {
        const rawError = provider === 'chutes'
          ? (error as Error).message
          : provider === 'ollama-byok' ? describeOllamaError(error) : describeOpenRouterError(error, byoActive);
        // Any 401/403 from /api/* in the chat path is a session problem: the
        // raw text never reaches the user (F4).
        const errorText = /LLM Error: 40[13]/.test(rawError) ? 'Sign in to start chatting — it\'s free' : rawError;
        // isError keeps the notice in the UI only — toProviderMessages drops it,
        // and the empty assistant placeholder is removed so the next request is clean.
        const errorMsg: Message = {
          role: 'system',
          content: `Error: ${errorText}`,
          isError: true,
        };
        setMessages(prev => [...prev.filter(m => m.id !== assistantMsg.id), errorMsg]);
        // Refund credits on error (not on user abort)
        if (charging && isAuthenticated && userId) {
          try {
            await supabaseService.addCredits(userId, cost, 'refund');
            refetchCredits();
          } catch {
            void 0;
          }
        } else if (charging) {
          const guestCredits = parseInt(localStorage.getItem('chutes_guest_credits') || '10');
          localStorage.setItem('chutes_guest_credits', String(guestCredits + cost));
        }
      }
    } finally {
      setIsLoading(false);
      setLoadingStatus(null);
      abortControllerRef.current = null;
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
