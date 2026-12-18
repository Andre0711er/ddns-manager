import type { Logger } from "../infrastructure/logging/logger.js";

export interface PeriodicJob {
  stop(): void;
}

export interface PeriodicJobOptions {
  readonly name: string;
  readonly intervalMs: number;
  readonly run: () => unknown;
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
  let running = false;
  const tick = async () => {
    if (running) {
      logger.warn({ job: name }, "previous run still in progress, skipping");
      return;
    }
    running = true;
    try {
      const result = await run();
      logger.debug({ job: name, result }, "job finished");
    } catch (error) {
      logger.error({ job: name, err: error }, "job failed");
    } finally {
      running = false;
    }
  };

  const timer = setInterval(tick, intervalMs);
  timer.unref();
  if (runImmediately) {
    void tick();
  }
  return { stop: () => clearInterval(timer) };
}
