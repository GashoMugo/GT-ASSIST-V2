/**
 * Quiet fallback for chat replies. A model that fails before anything has shown
 * is replaced by the next one in the list, on the same provider and the same
 * key. A reply that has started is never restarted.
 */

export const FREE_FALLBACK_MODELS = [
  'nvidia/nemotron-3.5-super-vl:free',
  'nvidia/nemotron-3.5-lightning:free',
];

export const FIRST_TEXT_TIMEOUT_MS = 30_000;

/** Refused keys and bad requests are reported, everything else is worth another try. */
const canTryAnother = (error: unknown): boolean => {
  const status = Number(/LLM Error: (\d{3})/.exec(error instanceof Error ? error.message : '')?.[1]);
  return !status || status === 402 || status === 404 || status === 429 || status >= 500;
};

export async function* streamWithFallback<C extends { type: string; text?: string }>(
  models: string[],
  run: (model: string, signal: AbortSignal, onStatus: (status: string | null) => void) => AsyncIterable<C>,
  options: {
    signal: AbortSignal;
    onStatus?: (status: string | null) => void;
    onSwitch?: (model: string) => void;
    timeoutMs?: number;
  }
): AsyncGenerator<C, void, unknown> {
  const { signal, onStatus, onSwitch, timeoutMs = FIRST_TEXT_TIMEOUT_MS } = options;

  for (let i = 0; i < models.length; i += 1) {
    const attempt = new AbortController();
    const stop = () => attempt.abort();
    if (signal.aborted) stop();
    signal.addEventListener('abort', stop);

    let shown = false;
    let answered = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout>;
    const disarm = () => clearTimeout(timer);
    const arm = () => {
      disarm();
      if (!shown) timer = setTimeout(() => { timedOut = true; attempt.abort(); }, timeoutMs);
    };
    let failure: unknown = new Error('LLM Error: empty reply');

    try {
      arm();
      // A search or tool step is progress, so it gets a fresh wait.
      const chunks = run(models[i], attempt.signal, (status) => { arm(); onStatus?.(status); });
      for await (const chunk of chunks) {
        if ((chunk.type === 'content' || chunk.type === 'thinking') && chunk.text) {
          if (!shown) {
            shown = true;
            disarm();
            if (i > 0) onSwitch?.(models[i]);
          }
          if (chunk.type === 'content') answered = true;
        }
        if (chunk.type === 'tool_result') answered = true;
        if (chunk.type === 'done' && !answered) break;
        yield chunk;
      }
      if (signal.aborted || answered) return;
    } catch (error) {
      if (signal.aborted || (shown && !timedOut)) throw error;
      if (!timedOut) {
        if (!canTryAnother(error)) throw error;
        failure = error;
      }
    } finally {
      disarm();
      signal.removeEventListener('abort', stop);
    }

    if (timedOut) failure = new Error('LLM Error: timed out');
    if (shown || i === models.length - 1) throw failure;
  }
}
