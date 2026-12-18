import type { Logger } from "../infrastructure/logging/logger.js";

export interface PeriodicJob {
  /** Stops the timer, aborts a run in progress and waits for it to end. */
  stop(): Promise<void>;
}

export interface PeriodicJobOptions {
  readonly name: string;
  readonly intervalMs: number;
  /** The signal is aborted when the job is stopped. */
  readonly run: (signal: AbortSignal) => unknown;
  readonly logger: Logger;
  /** Also run once right away (default true). */
  readonly runImmediately?: boolean;
}

/**
 * Runs `run` every `intervalMs`. Failures are logged and do not stop the job;
 * a run that is still in progress is not started a second time. The timer does
 * not keep the process alive.
 */
export function schedulePeriodic({
  name,
  intervalMs,
  run,
  logger,
  runImmediately = true,
}: PeriodicJobOptions): PeriodicJob {
  const abort = new AbortController();
  let running: Promise<void> | null = null;

  const execute = async () => {
    try {
      const result = await run(abort.signal);
      logger.debug({ job: name, result }, "job finished");
    } catch (error) {
      if (abort.signal.aborted) {
        logger.debug({ job: name }, "job aborted");
      } else {
        logger.error({ job: name, err: error }, "job failed");
      }
    }
  };
  const tick = () => {
    if (running !== null) {
      logger.warn({ job: name }, "previous run still in progress, skipping");
      return;
    }
    running = execute().finally(() => {
      running = null;
    });
  };

  const timer = setInterval(tick, intervalMs);
  timer.unref();
  if (runImmediately) {
    tick();
  }
  return {
    stop: async () => {
      clearInterval(timer);
      abort.abort(new Error(`job ${name} stopped`));
      await running;
    },
  };
}
