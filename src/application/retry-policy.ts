/** When a failed outbox event is tried again, and when we stop trying. */

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/** Wait after the 1st, 2nd, … failure; the last entry repeats. */
export const RETRY_DELAYS_MS: readonly number[] = [
  10 * SECOND,
  30 * SECOND,
  2 * MINUTE,
  10 * MINUTE,
  HOUR,
  6 * HOUR,
];

/** Events are given up this long after they occurred; the last try happens right at that point. */
export const GIVE_UP_AFTER_MS = 24 * HOUR;

export interface RetryInput {
  /** When the event occurred (ms since the epoch). */
  readonly occurredAt: number;
  readonly now: number;
  /** Number of failed attempts so far, including the one that just failed (≥ 1). */
  readonly attempts: number;
  /** A wait the other side asked for (HTTP 429); longer than the schedule wins. */
  readonly retryAfterMs?: number | undefined;
}

/** Time of the next attempt (ms since the epoch), or `null` to give up. */
export function nextAttemptAt({
  occurredAt,
  now,
  attempts,
  retryAfterMs,
}: RetryInput): number | null {
  const deadline = occurredAt + GIVE_UP_AFTER_MS;
  if (now >= deadline) {
    return null;
  }
  const index = Math.min(Math.max(attempts, 1), RETRY_DELAYS_MS.length) - 1;
  const delay = Math.max(RETRY_DELAYS_MS[index] as number, retryAfterMs ?? 0);
  return Math.min(now + delay, deadline);
}
