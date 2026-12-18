import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "../../test/helpers/logger.js";
import { QueueRunner } from "./queue-runner.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("QueueRunner", () => {
  it("logs failures under its name", async () => {
    const { logger, entries } = createTestLogger();
    const runner = new QueueRunner({
      name: "webhook delivery",
      fetchDue: () => ["item"],
      process: async () => {
        throw new Error("database is locked");
      },
      logger,
    });

    runner.notify();
    await vi.advanceTimersByTimeAsync(0);

    expect(entries).toContainEqual(
      expect.objectContaining({ level: "error", msg: "webhook delivery failed" }),
    );
  });

  it("does not report the abort of a stop as a failure", async () => {
    const { logger, entries } = createTestLogger();
    const runner = new QueueRunner({
      name: "webhook delivery",
      fetchDue: () => ["item"],
      process: (_item, signal) =>
        new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason));
        }),
      logger,
    });
    runner.start();
    await vi.advanceTimersByTimeAsync(0);

    await runner.stop();

    expect(entries.filter((e) => e.level === "error")).toEqual([]);
  });
});
