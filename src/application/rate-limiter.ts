import type { Clock } from "./ports.js";

export interface RateLimit {
  readonly limit: number;
  readonly windowMs: number;
}

export interface RateDecision {
  readonly allowed: boolean;
  /** Milliseconds until the current window ends (0 if allowed). */
  readonly retryAfterMs: number;
}

export interface RateLimiterOptions extends RateLimit {
  /** Most keys tracked at once; beyond that the oldest windows are dropped. */
  readonly maxKeys?: number;
}

const DEFAULT_MAX_KEYS = 100_000;
/** Expired windows are pruned at most this often, so pruning cannot run on every request. */
const PRUNE_INTERVAL_MS = 1000;

const ALLOWED: RateDecision = { allowed: true, retryAfterMs: 0 };

interface Window {
  start: number;
  count: number;
  /** A refusal in this window has already been reported (logged). */
  reported: boolean;
}

/**
 * In-memory fixed-window counter per key (an address or a username).
 * Memory is bounded by `maxKeys`; state is lost on restart, which only resets
 * the limits. Sufficient for a single instance.
 */
export class FixedWindowRateLimiter {
  readonly #windows = new Map<string, Window>();
  readonly #maxKeys: number;
  #lastPrune = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly options: RateLimiterOptions,
    private readonly clock: Clock,
  ) {
    this.#maxKeys = options.maxKeys ?? DEFAULT_MAX_KEYS;
  }

  /** Counts one event for `key` and says whether it is within the limit. */
  hit(key: string): RateDecision {
    const now = this.clock.now();
    let window = this.#current(key, now);
    if (window === undefined) {
      this.#makeRoom(now);
      window = { start: now, count: 0, reported: false };
      // re-insert so that Map order stays oldest-window-first for eviction
      this.#windows.delete(key);
      this.#windows.set(key, window);
    }
    window.count++;
    return window.count <= this.options.limit ? ALLOWED : this.#refused(window, now);
  }

  /** Whether one more event for `key` would still be within the limit, without counting it. */
  check(key: string): RateDecision {
    const now = this.clock.now();
    const window = this.#current(key, now);
    return window === undefined || window.count < this.options.limit
      ? ALLOWED
      : this.#refused(window, now);
  }

  /**
   * True the first time it is called for a key that is over the limit in the
   * current window, false afterwards: lets callers log a block once instead of
   * once per refused request.
   */
  claimReport(key: string): boolean {
    const window = this.#current(key, this.clock.now());
    if (window === undefined || window.reported || window.count < this.options.limit) {
      return false;
    }
    window.reported = true;
    return true;
  }

  reset(key: string): void {
    this.#windows.delete(key);
  }

  get size(): number {
    return this.#windows.size;
  }

  #current(key: string, now: number): Window | undefined {
    const window = this.#windows.get(key);
    return window !== undefined && now - window.start < this.options.windowMs ? window : undefined;
  }

  #refused(window: Window, now: number): RateDecision {
    return { allowed: false, retryAfterMs: window.start + this.options.windowMs - now };
  }

  #makeRoom(now: number): void {
    if (this.#windows.size < this.#maxKeys) {
      return;
    }
    if (now - this.#lastPrune >= PRUNE_INTERVAL_MS) {
      this.#lastPrune = now;
      for (const [key, window] of this.#windows) {
        if (now - window.start >= this.options.windowMs) this.#windows.delete(key);
      }
    }
    // Still full: drop the oldest windows (Map iteration follows insertion order).
    for (const key of this.#windows.keys()) {
      if (this.#windows.size < this.#maxKeys) break;
      this.#windows.delete(key);
    }
  }
}
