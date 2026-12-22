/**
 * Refusals from our own /api routes: no credits left, daily limit reached, credits
 * unavailable. They carry a `code` and a message that is safe to show as it is.
 */
export class ApiRefusal extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'ApiRefusal';
  }
}

/** True only for a real shortage, so no other failure is shown as "Insufficient credits". */
export const isInsufficientCredits = (error: unknown): boolean =>
  error instanceof ApiRefusal && error.code === 'insufficient_credits';

/** Throws an ApiRefusal when our server refused the call. Any other response is left alone. */
export const throwIfRefused = async (response: Response): Promise<void> => {
  if (response.ok || response.headers.get('X-Proxy-Error') !== '1') return;
  const data = (await response.clone().json().catch(() => null)) as { code?: string; error?: string } | null;
  if (data?.code) throw new ApiRefusal(data.code, data.error || 'Request refused');
};

/**
 * The credit charge one chat message runs on. The first call sets the id, and the calls that
 * follow for the same message (web search, the answer after a tool) send it, so the server
 * does not charge for each of them.
 */
export type MessageCharge = { id?: string };
