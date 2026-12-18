import type {
  Clock,
  EventHandler,
  OutboxEntry,
  OutboxRepository,
  TransactionRunner,
} from "../application/ports.js";
import { nextAttemptAt } from "../application/retry-policy.js";
import type { Logger } from "../infrastructure/logging/logger.js";
import { QueueRunner } from "./queue-runner.js";

export { DEFAULT_BATCH_SIZE, DEFAULT_POLL_INTERVAL_MS } from "./queue-runner.js";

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
 * Handlers must be quick and only depend on the DNS provider or the database;
 * slow work such as webhook delivery belongs in its own queue.
 */
export class OutboxDispatcher {
  readonly #options: OutboxDispatcherOptions;
  readonly #runner: QueueRunner<OutboxEntry>;

  constructor(options: OutboxDispatcherOptions) {
    this.#options = options;
    this.#runner = new QueueRunner({
      name: "outbox dispatch",
      fetchDue: (limit) => options.repositories.outbox.findDue(limit),
      process: (entry, signal) => this.#process(entry, signal),
      logger: options.logger,
      ...(options.pollIntervalMs === undefined ? {} : { pollIntervalMs: options.pollIntervalMs }),
      ...(options.batchSize === undefined ? {} : { batchSize: options.batchSize }),
    });
  }

  start(): void {
    this.#runner.start();
  }

  /** Processes due events soon; safe to call inside a transaction. */
  notify(): void {
    this.#runner.notify();
  }

  /** Stops the timer, aborts handlers that are still running and waits for them. */
  stop(): Promise<void> {
    return this.#runner.stop();
  }

  async #process(entry: OutboxEntry, signal: AbortSignal): Promise<void> {
    const { repositories, handlers, clock, logger } = this.#options;
    const { event } = entry;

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
