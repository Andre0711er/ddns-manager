import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "../../test/helpers/logger.js";
import { schedulePeriodic } from "./scheduler.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("schedulePeriodic", () => {
  it("runs right away and then at every interval until stopped", async () => {
    const { logger, entries } = createTestLogger();
    const run = vi.fn(() => "done");

    const job = schedulePeriodic({ name: "test", intervalMs: 1000, run, logger });
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2500);
    expect(run).toHaveBeenCalledTimes(3);
    expect(entries).toContainEqual(
      expect.objectContaining({ level: "debug", job: "test", result: "done" }),
    );

    job.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("can wait for the first interval", async () => {
    const { logger } = createTestLogger();
    const run = vi.fn();

    const job = schedulePeriodic({
      name: "test",
      intervalMs: 1000,
      run,
      logger,
      runImmediately: false,
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledOnce();
    job.stop();
  });

  it("logs failures and keeps running", async () => {
    const { logger, entries } = createTestLogger();
    const run = vi.fn().mockRejectedValueOnce(new Error("disk full")).mockResolvedValue("ok");

    const job = schedulePeriodic({ name: "backup", intervalMs: 1000, run, logger });
    await vi.advanceTimersByTimeAsync(1000);

    expect(run).toHaveBeenCalledTimes(2);
    expect(entries).toContainEqual(
      expect.objectContaining({ level: "error", job: "backup", msg: "job failed" }),
    );
    job.stop();
  });

  it("skips a tick while the previous run is still in progress", async () => {
    const { logger, entries } = createTestLogger();
    let finish: () => void = () => undefined;
    const run = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));

    const job = schedulePeriodic({ name: "slow", intervalMs: 1000, run, logger });
    await vi.advanceTimersByTimeAsync(1000);
    expect(run).toHaveBeenCalledOnce();
    expect(entries).toContainEqual(expect.objectContaining({ level: "warn", job: "slow" }));

    finish();
    await vi.advanceTimersByTimeAsync(1000);
    expect(run).toHaveBeenCalledTimes(2);
    job.stop();
  });

  it("aborts a run in progress on stop and waits for it to end", async () => {
    const { logger, entries } = createTestLogger();
    let seen: AbortSignal | undefined;
    const run = vi.fn(
      (signal: AbortSignal) =>
        new Promise<void>((_resolve, reject) => {
          seen = signal;
          signal.addEventListener("abort", () => reject(signal.reason));
        }),
    );
    const job = schedulePeriodic({ name: "reconcile", intervalMs: 1000, run, logger });
    await vi.advanceTimersByTimeAsync(0);

    await job.stop();

    expect(seen?.aborted).toBe(true);
    expect(entries).toContainEqual(
      expect.objectContaining({ level: "debug", job: "reconcile", msg: "job aborted" }),
    );
    expect(entries.filter((e) => e.level === "error")).toEqual([]);
  });

  it("stops at once when no run is in progress", async () => {
    const { logger } = createTestLogger();
    const job = schedulePeriodic({
      name: "idle",
      intervalMs: 1000,
      run: () => undefined,
      logger,
      runImmediately: false,
    });

    await expect(job.stop()).resolves.toBeUndefined();
  });

  it("does not keep the process alive", () => {
    const { logger } = createTestLogger();
    const unref = vi.fn();
    const spy = vi.spyOn(globalThis, "setInterval").mockReturnValue({ unref } as never);

    schedulePeriodic({
      name: "t",
      intervalMs: 1000,
      run: () => undefined,
      logger,
      runImmediately: false,
    });

    expect(unref).toHaveBeenCalledOnce();
    spy.mockRestore();
  });
});
