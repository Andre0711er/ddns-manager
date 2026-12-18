/**
 * Limits how many password verifications run at the same time. Argon2id is
 * deliberately expensive and failed attempts are only counted once a check has
 * finished, so without this gate one client could start thousands of checks in
 * parallel before its rate limit takes effect, and starve everyone else.
 *
 * At most `perKey` checks run per caller (address, IPv6 /64) and `total` overall;
 * a caller beyond that is refused at once instead of queueing.
 */
export interface VerificationGateOptions {
  /** Checks in flight per caller key. Default 1: a real client never sends logins in parallel. */
  readonly perKey?: number;
  /** Checks in flight overall. Default 8: twice the libuv thread pool that runs Argon2. */
  readonly total?: number;
}

export type GateRefusal = "caller_busy" | "server_busy";

export class VerificationGate {
  readonly #perKey: number;
  readonly #total: number;
  readonly #inFlight = new Map<string, number>();
  #running = 0;

  constructor({ perKey = 1, total = 8 }: VerificationGateOptions = {}) {
    if (!Number.isInteger(perKey) || perKey < 1 || !Number.isInteger(total) || total < perKey) {
      throw new RangeError("perKey must be at least 1 and total at least perKey");
    }
    this.#perKey = perKey;
    this.#total = total;
  }

  /** Checks currently running (for tests and metrics). */
  get running(): number {
    return this.#running;
  }

  /**
   * Runs `check` if the caller and the server have room, otherwise returns
   * the reason without running it. The slot is freed when `check` settles.
   * `perKey` overrides the default for this caller key.
   */
  async run<T>(
    key: string,
    check: () => Promise<T>,
    perKey: number = this.#perKey,
  ): Promise<
    { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: GateRefusal }
  > {
    const current = this.#inFlight.get(key) ?? 0;
    if (current >= perKey) {
      return { ok: false, reason: "caller_busy" };
    }
    if (this.#running >= this.#total) {
      return { ok: false, reason: "server_busy" };
    }
    this.#inFlight.set(key, current + 1);
    this.#running++;
    try {
      return { ok: true, value: await check() };
    } finally {
      this.#running--;
      const left = (this.#inFlight.get(key) as number) - 1;
      if (left === 0) {
        this.#inFlight.delete(key);
      } else {
        this.#inFlight.set(key, left);
      }
    }
  }
}

/** How long a refused caller should wait before trying again. */
export const GATE_RETRY_AFTER_MS = 5000;
