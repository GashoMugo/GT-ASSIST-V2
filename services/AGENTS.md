# DOX -- services

**External API services and business logic**

## Files

- chutes.ts -- Chutes API client (LLM, image gen, image edit, video gen, style transfer, remove bg, upscale, TTS, STT). Video routing: LTX 2.5 (chutesLtx25.ts) + Wan; LTX 2.3 removed 2026-08-29.
- retryFetch.ts -- `fetchWithRetry` helper: retries HTTP 429 (503 optional) with exponential backoff + jitter, honors AbortSignal, passes through all other statuses.
- supabase.ts -- Supabase client (user data, credits, billing, analytics)
- aiPhotoService.ts -- AI-powered Photoshop operations
- creditCosts.ts -- Credit prices shown to users. The server charges from its own list in api/chutes.ts; change both together
- apiErrors.ts -- `ApiRefusal` (no credits, daily limit, credits unavailable) and `isInsufficientCredits`
- brandStudioToolRuntime.ts -- Brand studio tool runtime
- search.ts -- Tavily/Brave web search via the /api/search proxy (API key injected server-side, never in the browser)
- toolOutputValidation.ts -- Runtime schema validation of external tool outputs (tier1: toolOutputsValidated): Tavily/Brave search, SearchContext, knowledge rows, embeddings, Brand Studio tool results

## Local Contracts

- Chutes API uses vonkaiser-* endpoints after June 2026 migration
- Credits are charged and refunded only by the api/ routes. Never change a balance from the browser
- One chat message is one charge: pass the same `MessageCharge` to every call made for it
- Never retry a request after a lost connection: it may have been charged
- Video generation (generateVideo) retries Chutes 429 ("Infrastructure at maximum capacity") up to 3 times with ~2s/4s/8s + jitter backoff via fetchWithRetry; other 4xx are never retried
- ValidationResult<T> is { ok: true; value; dropped } | { ok: false; errors } — narrow the failure branch with `ok === false`, never `!ok`: strictNullChecks is off in tsconfig, so `!ok` does not narrow the union (see formatErrors). Every ValidationResult call site in services/ uses this idiom; an eslint `no-restricted-syntax` rule (eslint.config.js, services/**) fails lint on `!<validated|validatedEmbedding|validatedRows|check>.ok`. The guard is name-based — a renamed variable or `!x?.ok` escapes it, so keep the names or extend the selector list
- A partial (stopped or cut off) or branched reply with a picture is stored in `messages.content` as `{ kind: 'partial-reply-v1', text, thinking, media }` (assistant rows only); all others are plain text. `loadMessages` decodes the object only; a string in an assistant row is the reply's own text. Never store `blob:` addresses
