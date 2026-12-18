import type { Logger } from "../infrastructure/logging/logger.js";

export const DEFAULT_POLL_INTERVAL_MS = 5000;
export const DEFAULT_BATCH_SIZE = 50;

export interface QueueRunnerOptions<T> {
  /** For log messages, e.g. `outbox dispatch`. */
  readonly name: string;
  /** Due items in the order they should be processed. */
  readonly fetchDue: (limit: number) => readonly T[];
  /** Handles one item and records the outcome; it must not throw for expected failures. */
  readonly process: (item: T, signal: AbortSignal) => Promise<void>;
  readonly logger: Logger;
  /** Fallback check for due items (retries, missed signals). */
  readonly pollIntervalMs?: number;
  readonly batchSize?: number;
}

/**
 * Works through a database queue one item at a time. `notify` wakes it right
 * after new work was stored; a timer catches retries that became due.
 */
export class QueueRunner<T> {
  readonly #options: QueueRunnerOptions<T>;
  readonly #abort = new AbortController();
  #timer: NodeJS.Timeout | undefined;
  #running: Promise<void> | null = null;
  #again = false;
  #stopped = false;

  constructor(options: QueueRunnerOptions<T>) {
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
   * Processes due items soon. Safe to call inside a transaction: the work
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

  /** Stops the timer, aborts the item in progress and waits for it. */
  async stop(): Promise<void> {
    this.#stopped = true;
    clearInterval(this.#timer);
    this.#abort.abort(new Error(`${this.#options.name} stopped`));
    await this.#running;
  }

  async #loop(): Promise<void> {
    await new Promise((resolve) => setImmediate(resolve));
    do {
      this.#again = false;
      try {
        await this.#drain();
      } catch (error) {
        if (!this.#abort.signal.aborted) {
          this.#options.logger.error({ err: error }, `${this.#options.name} failed`);
        }
      }
    } while (this.#again && !this.#stopped);
  }

  async #drain(): Promise<void> {
    const batchSize = this.#options.batchSize ?? DEFAULT_BATCH_SIZE;
    while (!this.#stopped) {
      const due = this.#options.fetchDue(batchSize);
      for (const item of due) {
        if (this.#stopped) return;
        await this.#options.process(item, this.#abort.signal);
      }
      if (due.length < batchSize) return;
    }
  }
}
