import { describe, expect, it } from "vitest";
import { GIVE_UP_AFTER_MS, nextAttemptAt, RETRY_DELAYS_MS } from "./retry-policy.js";

const occurredAt = Date.parse("2026-12-18T09:00:00.000Z");
const SECOND = 1000;
const HOUR = 3_600_000;

describe("nextAttemptAt", () => {
  it("follows the schedule 10 s, 30 s, 2 min, 10 min, 1 h, then every 6 h", () => {
    expect(RETRY_DELAYS_MS).toEqual([10, 30, 120, 600, 3600, 21_600].map((s) => s * SECOND));
    const delays = [1, 2, 3, 4, 5, 6, 7].map(
      (attempts) =>
        (nextAttemptAt({ occurredAt, now: occurredAt, attempts }) as number) - occurredAt,
    );
    expect(delays).toEqual([10, 30, 120, 600, 3600, 21_600, 21_600].map((s) => s * SECOND));
  });

  it("treats an attempt count below 1 like the first failure", () => {
    expect(nextAttemptAt({ occurredAt, now: occurredAt, attempts: 0 })).toBe(
      occurredAt + 10 * SECOND,
    );
  });

  it("waits longer when the provider asks for it, but not shorter", () => {
    const now = occurredAt + HOUR;
    expect(nextAttemptAt({ occurredAt, now, attempts: 1, retryAfterMs: 90 * SECOND })).toBe(
      now + 90 * SECOND,
    );
    expect(nextAttemptAt({ occurredAt, now, attempts: 1, retryAfterMs: 1 })).toBe(
      now + 10 * SECOND,
    );
  });

  it("makes the last attempt right at the deadline and then gives up", () => {
    const deadline = occurredAt + GIVE_UP_AFTER_MS;
    expect(GIVE_UP_AFTER_MS).toBe(24 * HOUR);

    expect(nextAttemptAt({ occurredAt, now: deadline - HOUR, attempts: 9 })).toBe(deadline);
    expect(nextAttemptAt({ occurredAt, now: deadline, attempts: 10 })).toBeNull();
    expect(nextAttemptAt({ occurredAt, now: deadline + 1, attempts: 10 })).toBeNull();
  });

  it("gives up after a bounded number of attempts on the default schedule", () => {
    let now = occurredAt;
    let attempts = 0;
    for (;;) {
      attempts++;
      const next = nextAttemptAt({ occurredAt, now, attempts });
      if (next === null) break;
      now = next;
    }
    expect(attempts).toBe(10);
    expect(now).toBe(occurredAt + GIVE_UP_AFTER_MS);
  });
});
