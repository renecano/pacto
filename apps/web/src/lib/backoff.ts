export interface BackoffOptions {
  /** Delay before the first retry, before jitter. */
  baseMs: number;
  /** Upper bound of the exponential delay, before jitter. */
  maxMs: number;
}

export const DEFAULT_BACKOFF: BackoffOptions = { baseMs: 500, maxMs: 30_000 };

/**
 * Exponential backoff with "equal jitter": half of the exponential delay is
 * fixed and the other half random. Clients that lose the server at the same
 * time (a deploy, a Wi-Fi drop at a hackathon) do not reconnect in lockstep,
 * and no retry is ever immediate.
 *
 * @param attempt 1 for the first retry.
 * @param random  value in [0, 1).
 */
export function backoffDelay(
  attempt: number,
  random: number,
  options: BackoffOptions = DEFAULT_BACKOFF,
): number {
  const n = Number.isFinite(attempt) ? Math.max(1, Math.floor(attempt)) : 1;
  const exp = Math.min(options.maxMs, options.baseMs * 2 ** Math.min(n - 1, 30));
  const r = Number.isFinite(random) ? Math.min(Math.max(random, 0), 1) : 0.5;
  return Math.round(exp / 2 + (r * exp) / 2);
}
