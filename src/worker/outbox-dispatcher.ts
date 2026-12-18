import type {
  Clock,
  EventHandler,
  OutboxEntry,
  OutboxRepository,
  TransactionRunner,
} from "../application/ports.js";
import { nextAttemptAt } from "../application/retry-policy.js";
import type { Logger } from "../infrastructure/logging/logger.js";

export const DEFAULT_POLL_INTERVAL_MS = 5000;
export const DEFAULT_BATCH_SIZE = 50;

export interface OutboxDispatcherOptions {
  readonly repositories: TransactionRunner & { readonly outbox: OutboxRepository };
  readonly handlers: readonly EventHandler[];
  readonly clock: Clock;
  readonly logger: Logger;
  /** Fallback check for due events (retries, missed signals). */
  readonly pollIntervalMs?: number;
  readonly batchSize?: number;
}

/**
 * Hands outbox events to the handlers, oldest first. `notify` wakes it right
 * after a change; a timer catches retries that became due. A failed event is
 * retried on the schedule of the retry policy and given up after 24 hours.
 */
export class OutboxDispatcher {
  readonly #options: OutboxDispatcherOptions;
  readonly #abort = new AbortController();
  #timer: NodeJS.Timeout | undefined;
  #running: Promise<void> | null = null;
  #again = false;
  #stopped = false;

  constructor(options: OutboxDispatcherOptions) {
    this.#options = options;
  }

  start(): void {
    this.#timer = setInterval(
      () => this.notify(),
      this.#options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    );
    this.#timer.unref();
    this.notify();
  }

  /**
   * Processes due events soon. Safe to call inside a transaction: the work
   * starts in a later turn of the event loop, after the commit.
   */
  notify(): void {
    if (this.#stopped) {
      return;
    }
    if (this.#running !== null) {
      this.#again = true;
      return;
    }
    this.#running = this.#loop().finally(() => {
      this.#running = null;
    });
  }

  /** Stops the timer, aborts handlers that are still running and waits for them. */
  async stop(): Promise<void> {
    this.#stopped = true;
    clearInterval(this.#timer);
    this.#abort.abort(new Error("dispatcher stopped"));
    await this.#running;
  }

  async #loop(): Promise<void> {
    await new Promise((resolve) => setImmediate(resolve));
    do {
      this.#again = false;
      try {
        await this.#drain();
      } catch (error) {
        this.#options.logger.error({ err: error }, "outbox dispatch failed");
      }
    } while (this.#again && !this.#stopped);
  }

  async #drain(): Promise<void> {
    const batchSize = this.#options.batchSize ?? DEFAULT_BATCH_SIZE;
    while (!this.#stopped) {
      const due = this.#options.repositories.outbox.findDue(batchSize);
      for (const entry of due) {
        if (this.#stopped) return;
        await this.#process(entry);
      }
      if (due.length < batchSize) return;
    }
  }

  async #process(entry: OutboxEntry): Promise<void> {
    const { repositories, handlers, clock, logger } = this.#options;
    const { event } = entry;
    const signal = this.#abort.signal;

    const failures: { readonly handler: EventHandler; readonly error: unknown }[] = [];
    for (const handler of handlers) {
      try {
        await handler.handle(event, signal);
      } catch (error) {
        if (signal.aborted) return; // left as it is; handled again after the restart
        failures.push({ handler, error });
      }
    }

    if (failures.length === 0) {
      repositories.outbox.markProcessed(event.id);
      logger.debug({ eventId: event.id, type: event.type }, "event processed");
      return;
    }

    const attempts = entry.attempts + 1;
    const message = failures
      .map(({ handler, error }) => `${handler.name}: ${messageOf(error)}`)
      .join("; ");
    const now = clock.now();
    const next = nextAttemptAt({
      occurredAt: Date.parse(event.occurredAt),
      now,
      attempts,
      retryAfterMs: longestRetryAfter(failures.map((f) => f.error)),
    });
    const details = { eventId: event.id, type: event.type, attempts, error: message };

    if (next === null) {
      repositories.transaction(() => {
        repositories.outbox.markGivenUp(event.id, `gave up after ${attempts} attempts: ${message}`);
        for (const { handler, error } of failures) {
          for (const follow of handler.giveUp?.(event, error, attempts) ?? []) {
            repositories.outbox.append(follow);
          }
        }
      });
      logger.error(details, "event given up");
    } else {
      repositories.outbox.markFailed(event.id, message, new Date(next).toISOString());
      logger.warn(
        { ...details, nextAttemptAt: new Date(next).toISOString() },
        "event failed, will retry",
      );
    }
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The longest `retryAfterMs` any of the errors carries (e.g. `ProviderError`, `DnsSyncError`). */
function longestRetryAfter(errors: readonly unknown[]): number | undefined {
  let longest: number | undefined;
  for (const error of errors) {
    const value = (error as { retryAfterMs?: unknown } | null)?.retryAfterMs;
    if (typeof value === "number" && (longest === undefined || value > longest)) {
      longest = value;
    }
  }
  return longest;
}
