import React from 'react';
import { X } from 'lucide-react';
import { AppSettings, AVAILABLE_MODELS, BRAND_STUDIO_MODEL_ID, BRAND_VISION_MODEL_IDS, ChatProvider, DEFAULT_CHAT_PROVIDER, DEFAULT_OLLAMA_MODEL, isOpenRouterProvider, getModelShortName } from '../types';
import { fetchOpenRouterModels, type OpenRouterModel } from '../services/openrouter';
import { getOpenRouterKey } from '../services/openrouterKey';
import { fetchOllamaModels } from '../services/ollama';
import { getOllamaKey } from '../services/ollamaKey';
import { Button } from './UI';

type ChatMode = 'chat' | 'brand';

type LogoModelPickerProps = {
  isOpen: boolean;
  onClose: () => void;
  chatMode: ChatMode;
  onChatModeChange: (mode: ChatMode) => void;
  settings: AppSettings;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  isAuthenticated: boolean;
  onRequestAuth: () => void;
  anchorRect?: DOMRect | null;
  anchorEl?: HTMLElement | null;
};

export const LogoModelPicker: React.FC<LogoModelPickerProps> = ({
  isOpen,
  onClose,
  chatMode,
  onChatModeChange,
  settings,
  onUpdateSettings,
  isAuthenticated,
  onRequestAuth,
  anchorRect,
  anchorEl,
}) => {
  const panelRef = React.useRef<HTMLDivElement | null>(null);
  const isDesktopDropdown = typeof window !== 'undefined'
    && window.matchMedia('(min-width: 640px)').matches
    && window.matchMedia('(hover: hover) and (pointer: fine)').matches;
  const isMobile = typeof window !== 'undefined'
    && window.matchMedia('(max-width: 639px)').matches;

  const provider = chatMode === 'brand' ? 'chutes' : (settings.provider ?? DEFAULT_CHAT_PROVIDER);
  const [orModels, setOrModels] = React.useState<OpenRouterModel[] | null>(null);
  const [orError, setOrError] = React.useState<string | null>(null);
  const [ollamaModels, setOllamaModels] = React.useState<string[]>([]);

  React.useEffect(() => {
    if (!isOpen || provider !== 'ollama-byok' || !isAuthenticated) return;
    let cancelled = false;
    setOrError(null);
    fetchOllamaModels()
      .then((models) => { if (!cancelled) setOllamaModels(models); })
      .catch((err: Error) => { if (!cancelled) setOrError(err.message); });
    return () => { cancelled = true; };
  }, [isOpen, provider, isAuthenticated]);

  React.useEffect(() => {
    if (!isOpen || !isOpenRouterProvider(provider) || !isAuthenticated) return;
    let cancelled = false;
    setOrError(null);
    fetchOpenRouterModels(provider === 'openrouter-byok' ? getOpenRouterKey() : '')
      .then((models) => { if (!cancelled) setOrModels(models); })
      .catch((err: Error) => { if (!cancelled) setOrError(err.message); });
    return () => { cancelled = true; };
  }, [isOpen, provider, isAuthenticated]);

  React.useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  React.useEffect(() => {
    if (!isOpen) return;
    if (!isDesktopDropdown) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (panelRef.current && panelRef.current.contains(target)) return;
      if (anchorEl && anchorEl.contains(target)) return;
      onClose();
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [isOpen, isDesktopDropdown, anchorEl, onClose]);

  if (!isOpen) return null;

  const usesOpenRouter = isOpenRouterProvider(provider);
  const usesOllama = provider === 'ollama-byok';
  const brandModelId = settings.brandModel || BRAND_STUDIO_MODEL_ID;
  const activeModelId = chatMode === 'brand'
    ? brandModelId
    : usesOpenRouter
      ? (settings.openrouterModel || '')
      : usesOllama
        ? (settings.ollamaModel || DEFAULT_OLLAMA_MODEL)
        : settings.model;

  const brandModels = BRAND_VISION_MODEL_IDS.map((id) => AVAILABLE_MODELS.find((m) => m.id === id)).filter(Boolean) as Array<
    (typeof AVAILABLE_MODELS)[number]
  >;

  type PickerModel = { id: string; shortName: string; badge?: string; vision?: boolean };
  const hasKey = Boolean(getOpenRouterKey());
  const hasOllamaKey = Boolean(getOllamaKey());
  // Both modes get the server's allowlist, so every row is Free or Stealth.
  const hasStealth = usesOpenRouter && (orModels ?? []).some((m) => m.stealth);
  const listModels: PickerModel[] = !isAuthenticated
    ? []
    : chatMode === 'brand'
      ? brandModels.map((m) => ({ id: m.id, shortName: m.shortName, vision: true }))
      : usesOllama
        ? ollamaModels.map((id) => ({ id, shortName: id }))
        : usesOpenRouter
        ? (orModels ?? []).map((m) => ({
          id: m.id,
          shortName: m.name || m.id,
          badge: m.stealth ? 'Stealth' : 'Free',
          // I2: the badge the server will actually honour (input_modalities).
          vision: (m.inputModalities ?? []).includes('image'),
        }))
        : AVAILABLE_MODELS.map((m) => ({
          id: m.id,
          shortName: m.shortName,
          badge: m.badge,
          vision: Boolean(m.supportsVision),
        }));

  // F2: the dropdown is the provider switch — it edits the same saved setting
  // the Settings page does, so there is one source of truth.
  const providerOptions: Array<{ id: ChatProvider; label: string }> = [
    { id: 'chutes', label: 'GashoTech Chutes' },
    { id: 'openrouter-free', label: 'OpenRouter Free' },
    ...(hasKey ? [{ id: 'openrouter-byok' as const, label: 'OpenRouter, my own key' }] : []),
    ...(hasOllamaKey ? [{ id: 'ollama-byok' as const, label: 'Ollama, my own key' }] : []),
  ];
  const providerPanel = chatMode === 'brand' ? null : (
    <div className="px-3 pb-2">
      <div className="px-1 pb-1 text-[10px] font-black uppercase tracking-widest text-slate-400">Provider</div>
      <div className="grid grid-cols-1 gap-1">
        {providerOptions.map((option) => {
          const selected = provider === option.id;
          return (
            <button
              key={option.id}
              type="button"
              onClick={() => {
                if (!isAuthenticated) { onClose(); onRequestAuth(); return; }
                onUpdateSettings({ provider: option.id });
              }}
              className={`w-full text-left px-3 py-1.5 rounded-xl border text-[11px] font-black transition-colors ${selected
                ? 'bg-primary/10 border-primary/20 text-primary'
                : 'bg-white/40 dark:bg-white/5 border-white/40 dark:border-white/10 text-slate-700 dark:text-slate-200 hover:bg-black/5 dark:hover:bg-white/10'
                }`}
            >
              {option.label}
            </button>
          );
        })}
        {(!hasKey || !hasOllamaKey) && (
          <button
            type="button"
            onClick={() => { onClose(); window.dispatchEvent(new CustomEvent('open-account-settings')); }}
            className="w-full text-left px-3 py-1.5 rounded-xl text-[11px] font-bold text-primary hover:bg-primary/5"
          >
            Add your own key in Settings
          </button>
        )}
      </div>
    </div>
  );
  const signInNotice = (
    <div className="px-4 pb-4 pt-1 text-center space-y-2">
      <p className="text-[12px] text-slate-500 dark:text-slate-300">Sign in to see models</p>
      <p className="text-[13px] font-bold text-slate-800 dark:text-slate-100">Sign in to start chatting — it's free</p>
      <Button size="sm" onClick={() => { onClose(); onRequestAuth(); }}>Sign In</Button>
    </div>
  );

  const activeShortName = usesOpenRouter
    ? (listModels.find((m) => m.id === activeModelId)?.shortName || activeModelId)
    : getModelShortName(activeModelId);
  const headerSubtitle = !isAuthenticated
    ? 'Sign in to see models'
    : (usesOpenRouter || usesOllama) && listModels.length === 0
      ? (orError || 'Loading models…')
      : (activeShortName || activeModelId || 'Select a model');

  const onSelectModel = (modelId: string) => {
    if (chatMode === 'brand') {
      onUpdateSettings({ brandModel: modelId });
      onClose();
      return;
    }
    onUpdateSettings(usesOpenRouter ? { openrouterModel: modelId } : usesOllama ? { ollamaModel: modelId } : { model: modelId });
    onClose();
  };

  const desktopWidth = 320;
  const margin = 12;
  const desktopTop = anchorRect ? Math.round(anchorRect.bottom + 10) : 88;
  const desktopLeft = (() => {
    if (typeof window === 'undefined') return margin;
    const vw = window.innerWidth;
    const base = anchorRect ? anchorRect.left : (vw - desktopWidth) / 2;
    return Math.round(Math.min(Math.max(margin, base), vw - desktopWidth - margin));
  })();

  if (isDesktopDropdown) {
    return (
      <div className="fixed inset-0 z-[120] pointer-events-none">
        <div
          ref={panelRef}
          onMouseLeave={onClose}
          className="pointer-events-auto fixed overflow-hidden bg-white/95 dark:bg-[#0f172a]/95 border border-white/60 dark:border-white/10 shadow-[0_30px_60px_-15px_rgba(0,0,0,0.3)] dark:shadow-[0_40px_70px_-10px_rgba(0,0,0,0.6)] rounded-3xl animate-in fade-in zoom-in-95"
          style={{ top: desktopTop, left: desktopLeft, width: desktopWidth, maxHeight: 'min(70vh, 34rem)' }}
        >
          <div className="flex items-center justify-between px-4 py-3 border-b border-gray-200/60 dark:border-white/10">
            <div className="min-w-0">
              <div className="text-xs font-black text-slate-900 dark:text-white tracking-tight">Model</div>
              <div className="text-[11px] text-slate-500 dark:text-slate-300 truncate">
                Active: <span className="font-semibold text-primary">{headerSubtitle}</span>
              </div>
              {hasStealth && (
                <div className="text-[10px] text-slate-500 dark:text-slate-400">
                  Stealth = free, may log prompts for training.
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={onClose}
              className="h-8 w-8 rounded-full flex items-center justify-center text-slate-500 hover:text-slate-800 dark:text-slate-300 dark:hover:text-white hover:bg-black/5 dark:hover:bg-white/10 transition-colors"
              title="Close"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="px-3 pt-3 pb-2">
            <div className="rounded-2xl bg-black/5 dark:bg-white/10 p-1 border border-white/10 shadow-inner flex">
              <button
                type="button"
                onClick={() => onChatModeChange('chat')}
                className={`flex-1 px-3 py-1.5 rounded-xl text-[11px] font-black transition-all ${chatMode === 'chat'
                  ? 'bg-white dark:bg-slate-800 text-primary shadow-sm'
                  : 'text-slate-500 dark:text-slate-300 hover:bg-black/5 dark:hover:bg-white/5'
                  }`}
              >
                Chat
              </button>
              <button
                type="button"
                onClick={() => onChatModeChange('brand')}
                className={`flex-1 px-3 py-1.5 rounded-xl text-[11px] font-black transition-all ${chatMode === 'brand'
                  ? 'bg-white dark:bg-slate-800 text-primary shadow-sm'
                  : 'text-slate-500 dark:text-slate-300 hover:bg-black/5 dark:hover:bg-white/5'
                  }`}
              >
                Brand
              </button>
            </div>
          </div>

          {providerPanel}
          {!isAuthenticated && signInNotice}
          <div className="px-2 pb-3 overflow-y-auto custom-scrollbar" style={{ maxHeight: 'calc(min(70vh, 34rem) - 6.25rem)' }}>
            <div className="grid grid-cols-1 gap-1 px-1">
              {listModels.map((m) => {
                const selected = m.id === activeModelId;
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => onSelectModel(m.id)}
                    className={`w-full text-left px-3 py-2 rounded-2xl border transition-colors flex items-center justify-between gap-3 ${selected
                      ? 'bg-primary/10 border-primary/20 text-primary'
                      : 'bg-white/40 dark:bg-white/5 border-white/40 dark:border-white/10 text-slate-800 dark:text-slate-100 hover:bg-black/5 dark:hover:bg-white/10'
                      }`}
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 min-w-0">
                        <div className="text-[13px] font-black truncate">{m.shortName}</div>
                        {m.badge && (
                          <span className="shrink-0 text-[9px] font-black uppercase tracking-widest px-1.5 py-0.5 rounded-full bg-primary/10 text-primary border border-primary/20">
                            {m.badge}
                          </span>
                        )}
                        {m.vision && (
                          <span className="shrink-0 text-[9px] font-black uppercase tracking-widest px-1.5 py-0.5 rounded-full bg-emerald-500/10 text-emerald-600 border border-emerald-500/20">
                            Vision
                          </span>
                        )}
                      </div>
                      <div className="text-[10px] text-slate-500 dark:text-slate-300 truncate">{m.id}</div>
                    </div>
                    {selected && (
                      <div className="shrink-0 h-6 w-6 rounded-full bg-primary/15 flex items-center justify-center text-primary font-black text-[11px]">
                        ✓
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (isMobile && anchorRect) {
    const top = Math.round(anchorRect.bottom + 8);
    return (
      <div className="fixed inset-0 z-[120]">
        <div className="absolute inset-0" onClick={onClose} />
        <div
          ref={panelRef}
          className="fixed left-3 right-3 overflow-hidden bg-white/95 dark:bg-[#0f172a]/95 border border-white/60 dark:border-white/10 shadow-[0_30px_60px_-15px_rgba(0,0,0,0.3)] dark:shadow-[0_40px_70px_-10px_rgba(0,0,0,0.6)] rounded-3xl animate-in fade-in zoom-in-95 slide-in-from-top-2 flex flex-col"
          style={{ top, maxHeight: 'min(65vh, 30rem)' }}
        >
          <div className="flex items-center justify-between px-4 py-3 border-b border-gray-200/60 dark:border-white/10">
            <div className="min-w-0">
              <div className="text-xs font-black text-slate-900 dark:text-white tracking-tight">Model</div>
              <div className="text-[11px] text-slate-500 dark:text-slate-300 truncate">
                Active: <span className="font-semibold text-primary">{headerSubtitle}</span>
              </div>
              {hasStealth && (
                <div className="text-[10px] text-slate-500 dark:text-slate-400">
                  Stealth = free, may log prompts for training.
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={onClose}
              className="h-8 w-8 rounded-full flex items-center justify-center text-slate-500 hover:text-slate-800 dark:text-slate-300 dark:hover:text-white hover:bg-black/5 dark:hover:bg-white/10 transition-colors"
              title="Close"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="px-3 pt-3 pb-2">
            <div className="rounded-2xl bg-black/5 dark:bg-white/10 p-1 border border-white/10 shadow-inner flex">
              <button
                type="button"
                onClick={() => onChatModeChange('chat')}
                className={`flex-1 px-3 py-1.5 rounded-xl text-[11px] font-black transition-all ${chatMode === 'chat'
                  ? 'bg-white dark:bg-slate-800 text-primary shadow-sm'
                  : 'text-slate-500 dark:text-slate-300 hover:bg-black/5 dark:hover:bg-white/5'
                  }`}
              >
                Chat
              </button>
              <button
                type="button"
                onClick={() => onChatModeChange('brand')}
                className={`flex-1 px-3 py-1.5 rounded-xl text-[11px] font-black transition-all ${chatMode === 'brand'
                  ? 'bg-white dark:bg-slate-800 text-primary shadow-sm'
                  : 'text-slate-500 dark:text-slate-300 hover:bg-black/5 dark:hover:bg-white/5'
                  }`}
              >
                Brand
              </button>
            </div>
          </div>

          {providerPanel}
          {!isAuthenticated && signInNotice}
          <div className="px-2 pb-3 overflow-y-auto custom-scrollbar flex-1">
            <div className="grid grid-cols-1 gap-1 px-1">
              {listModels.map((m) => {
                const selected = m.id === activeModelId;
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => onSelectModel(m.id)}
                    className={`w-full text-left px-3 py-1.5 rounded-2xl border transition-colors flex items-center justify-between gap-3 ${selected
                      ? 'bg-primary/10 border-primary/20 text-primary'
                      : 'bg-white/40 dark:bg-white/5 border-white/40 dark:border-white/10 text-slate-800 dark:text-slate-100 hover:bg-black/5 dark:hover:bg-white/10'
                      }`}
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 min-w-0">
                        <div className="text-[12px] font-black truncate">{m.shortName}</div>
                        {m.badge && (
                          <span className="shrink-0 text-[9px] font-black uppercase tracking-widest px-1.5 py-0.5 rounded-full bg-primary/10 text-primary border border-primary/20">
                            {m.badge}
                          </span>
                        )}
                        {m.vision && (
                          <span className="shrink-0 text-[9px] font-black uppercase tracking-widest px-1.5 py-0.5 rounded-full bg-emerald-500/10 text-emerald-600 border border-emerald-500/20">
                            Vision
                          </span>
                        )}
                      </div>
                      <div className="hidden min-[420px]:block text-[10px] text-slate-500 dark:text-slate-300 truncate">{m.id}</div>
                    </div>
                    {selected && (
                      <div className="shrink-0 h-6 w-6 rounded-full bg-primary/15 flex items-center justify-center text-primary font-black text-[11px]">
                        ✓
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 z-[120]">
      <div className="absolute inset-0 bg-slate-900/40 dark:bg-black/80 backdrop-blur-sm" onClick={onClose} />
      <div className="fixed z-[130] left-0 right-0 bottom-0 sm:bottom-auto sm:top-24 sm:left-1/2 sm:-translate-x-1/2 w-full sm:w-[min(26rem,calc(100vw-1.5rem))] max-h-[82vh] overflow-hidden bg-white/95 dark:bg-[#0f172a]/95 border border-white/60 dark:border-white/10 shadow-[0_30px_60px_-15px_rgba(0,0,0,0.3)] dark:shadow-[0_40px_70px_-10px_rgba(0,0,0,0.6)] rounded-t-3xl sm:rounded-3xl animate-in fade-in slide-in-from-bottom-6 sm:slide-in-from-top-2">
        <div className="flex items-center justify-between px-4 py-3 border-b border-gray-200/60 dark:border-white/10">
          <div className="min-w-0">
            <div className="text-xs font-black text-slate-900 dark:text-white tracking-tight">Select model</div>
            <div className="text-[11px] text-slate-500 dark:text-slate-300 truncate">
              Active: <span className="font-semibold text-primary">{headerSubtitle}</span>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="h-8 w-8 rounded-full flex items-center justify-center text-slate-500 hover:text-slate-800 dark:text-slate-300 dark:hover:text-white hover:bg-black/5 dark:hover:bg-white/10 transition-colors"
            title="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-4 pt-3 pb-2">
          <div className="rounded-2xl bg-black/5 dark:bg-white/10 p-1 border border-white/10 shadow-inner flex">
            <button
              type="button"
              onClick={() => onChatModeChange('chat')}
              className={`flex-1 px-3 py-1.5 rounded-xl text-[11px] font-black transition-all ${chatMode === 'chat'
                ? 'bg-white dark:bg-slate-800 text-primary shadow-sm'
                : 'text-slate-500 dark:text-slate-300 hover:bg-black/5 dark:hover:bg-white/5'
                }`}
            >
              Chat
            </button>
            <button
              type="button"
              onClick={() => onChatModeChange('brand')}
              className={`flex-1 px-3 py-1.5 rounded-xl text-[11px] font-black transition-all ${chatMode === 'brand'
                ? 'bg-white dark:bg-slate-800 text-primary shadow-sm'
                : 'text-slate-500 dark:text-slate-300 hover:bg-black/5 dark:hover:bg-white/5'
                }`}
            >
              Brand (Vision)
            </button>
          </div>
        </div>

        {providerPanel}
        {!isAuthenticated && signInNotice}
        <div className="px-2 pb-4 overflow-y-auto max-h-[calc(82vh-7.75rem)] custom-scrollbar">
          <div className="grid grid-cols-1 gap-1 px-2">
            {listModels.map((m) => {
              const selected = m.id === activeModelId;
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => onSelectModel(m.id)}
                  className={`w-full text-left px-3 py-2.5 rounded-2xl border transition-colors flex items-center justify-between gap-3 ${selected
                    ? 'bg-primary/10 border-primary/20 text-primary'
                    : 'bg-white/40 dark:bg-white/5 border-white/40 dark:border-white/10 text-slate-800 dark:text-slate-100 hover:bg-black/5 dark:hover:bg-white/10'
                    }`}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 min-w-0">
                      <div className="text-[13px] font-black truncate">{m.shortName}</div>
                      {m.badge && (
                        <span className="shrink-0 text-[9px] font-black uppercase tracking-widest px-1.5 py-0.5 rounded-full bg-primary/10 text-primary border border-primary/20">
                          {m.badge}
                        </span>
                      )}
                      {m.vision && (
                        <span className="shrink-0 text-[9px] font-black uppercase tracking-widest px-1.5 py-0.5 rounded-full bg-emerald-500/10 text-emerald-600 border border-emerald-500/20">
                          Vision
                        </span>
                      )}
                    </div>
                    <div className="text-[10px] text-slate-500 dark:text-slate-300 truncate">{m.id}</div>
                  </div>
                  {selected && (
                    <div className="shrink-0 h-6 w-6 rounded-full bg-primary/15 flex items-center justify-center text-primary font-black text-[11px]">
                      ✓
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
};
