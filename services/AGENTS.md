# DOX -- services

**External API services and business logic**

## Files

- chutes.ts -- Chutes API client (LLM, image gen, image edit, video gen, style transfer, remove bg, upscale, TTS, STT). Video routing: LTX 2.5 (chutesLtx25.ts) + Wan; LTX 2.3 removed 2026-08-29.
- retryFetch.ts -- `fetchWithRetry` helper: retries HTTP 429 (503 optional) with exponential backoff + jitter, honors AbortSignal, passes through all other statuses.
- supabase.ts -- Supabase client (user data, credits, billing, analytics)
- aiPhotoService.ts -- AI-powered Photoshop operations with credit deduction
- creditCosts.ts -- Credit cost definitions for all AI features
- brandStudioToolRuntime.ts -- Brand studio tool runtime
- openrouter.ts / openrouterKey.ts -- OpenRouter chat client and browser-only own key (`/api/openrouter`)
- keyOwner.ts -- who is signed in, so own AI keys are stored per person
- platformUse.ts -- what a chat may use that runs on our keys (search, voice, saved documents)
- ollama.ts / ollamaKey.ts -- Ollama cloud chat client and browser-only own key (`/api/ollama`, no platform key)
- chatFallback.ts -- tries the next free model when one fails before any text shows
- search.ts -- Tavily/Brave web search via the /api/search proxy (API key injected server-side, never in the browser)
- toolOutputValidation.ts -- Runtime schema validation of external tool outputs (tier1: toolOutputsValidated): Tavily/Brave search, SearchContext, knowledge rows, embeddings, Brand Studio tool results

## Local Contracts

- Own AI keys stay in localStorage, travel only as a request header to our proxy, and are never written to Supabase, logs, URLs, caches or error text (proof: `scripts/own_key_smoke.mjs`)
- `/api/openrouter` and `/api/ollama` call fixed provider addresses only
- Own AI keys are stored under the signed-in user id; signed out, none is readable
- While a chat runs on the person's own AI key, nothing of ours is spent: web search, voice and saved documents run only on a key the person supplied (`ownKeyOnly` in chutes.ts, `platformUse.ts`)
- `/api/ollama` answers 403 for a refused key; 401 means sign in again
- Chat errors reach the person as one plain sentence
- Chutes API uses vonkaiser-* endpoints after June 2026 migration
- Credit deduction pattern: deductCredits(userId, action, model_used?) returns boolean
- All AI operations are credit-gated via isAuthenticated + deductCredits
- Video generation (generateVideo) retries Chutes 429 ("Infrastructure at maximum capacity") up to 3 times with ~2s/4s/8s + jitter backoff via fetchWithRetry; other 4xx are never retried
- ValidationResult<T> is { ok: true; value; dropped } | { ok: false; errors } — narrow the failure branch with `ok === false`, never `!ok`: strictNullChecks is off in tsconfig, so `!ok` does not narrow the union (see formatErrors). Every ValidationResult call site in services/ uses this idiom; an eslint `no-restricted-syntax` rule (eslint.config.js, services/**) fails lint on `!<validated|validatedEmbedding|validatedRows|check>.ok`. The guard is name-based — a renamed variable or `!x?.ok` escapes it, so keep the names or extend the selector list
