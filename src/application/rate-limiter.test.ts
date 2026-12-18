import { describe, expect, it } from "vitest";
import { createFakeClock } from "../../test/helpers/clock.js";
import { FixedWindowRateLimiter } from "./rate-limiter.js";

describe("FixedWindowRateLimiter", () => {
  it("allows up to the limit per window and then reports when to retry", () => {
    const clock = createFakeClock();
    const limiter = new FixedWindowRateLimiter({ limit: 3, windowMs: 60_000 }, clock);

    expect([1, 2, 3].map(() => limiter.hit("a").allowed)).toEqual([true, true, true]);
    clock.advance(15_000);
    expect(limiter.hit("a")).toEqual({ allowed: false, retryAfterMs: 45_000 });
    expect(limiter.check("a")).toEqual({ allowed: false, retryAfterMs: 45_000 });
    expect(limiter.hit("b")).toEqual({ allowed: true, retryAfterMs: 0 });
  });

  it("starts a new window once the old one has passed", () => {
    const clock = createFakeClock();
    const limiter = new FixedWindowRateLimiter({ limit: 1, windowMs: 1000 }, clock);
    limiter.hit("a");
    expect(limiter.hit("a").allowed).toBe(false);

    clock.advance(1000);
    expect(limiter.check("a").allowed).toBe(true);
    expect(limiter.hit("a").allowed).toBe(true);
  });

  it("check does not count and tells whether one more event would be allowed", () => {
    const clock = createFakeClock();
    const limiter = new FixedWindowRateLimiter({ limit: 1, windowMs: 1000 }, clock);

    expect(limiter.check("a")).toEqual({ allowed: true, retryAfterMs: 0 });
    limiter.check("a");
    expect(limiter.hit("a").allowed).toBe(true);
    // the limit is used up: one more would be refused
    expect(limiter.check("a")).toEqual({ allowed: false, retryAfterMs: 1000 });
  });

  it("reports a block once per window", () => {
    const clock = createFakeClock();
    const limiter = new FixedWindowRateLimiter({ limit: 1, windowMs: 1000 }, clock);

    expect(limiter.claimReport("a")).toBe(false);
    limiter.hit("a");
    expect(limiter.claimReport("a")).toBe(true);
    limiter.hit("a");
    expect(limiter.claimReport("a")).toBe(false);

    clock.advance(1000);
    expect(limiter.claimReport("a")).toBe(false);
    limiter.hit("a");
    expect(limiter.claimReport("a")).toBe(true);
  });

  it("does not report keys below the limit", () => {
    const clock = createFakeClock();
    const limiter = new FixedWindowRateLimiter({ limit: 3, windowMs: 1000 }, clock);
    limiter.hit("a");

    expect(limiter.claimReport("a")).toBe(false);
  });

  it("reset forgets a key", () => {
    const clock = createFakeClock();
    const limiter = new FixedWindowRateLimiter({ limit: 1, windowMs: 1000 }, clock);
    limiter.hit("a");
    limiter.hit("a");

    limiter.reset("a");

    expect(limiter.hit("a").allowed).toBe(true);
  });

  it("drops expired windows when the key limit is reached", () => {
    const clock = createFakeClock();
    const limiter = new FixedWindowRateLimiter({ limit: 1, windowMs: 1000, maxKeys: 3 }, clock);
    limiter.hit("old-1");
    limiter.hit("old-2");
    clock.advance(500);
    limiter.hit("recent");
    clock.advance(600);

    limiter.hit("new");

    expect(limiter.size).toBe(2);
    expect(limiter.check("recent").allowed).toBe(false);
  });

  it("evicts the oldest windows when all are still running", () => {
    const clock = createFakeClock();
    const limiter = new FixedWindowRateLimiter({ limit: 1, windowMs: 60_000, maxKeys: 3 }, clock);
    for (const key of ["a", "b", "c"]) {
      limiter.hit(key);
      clock.advance(10);
    }

    limiter.hit("d");

    expect(limiter.size).toBe(3);
    expect(limiter.check("a").allowed).toBe(true); // evicted, so counting starts over
    expect(limiter.check("b").allowed).toBe(false);
  });

  it("orders a restarted window as the newest", () => {
    const clock = createFakeClock();
    const limiter = new FixedWindowRateLimiter({ limit: 1, windowMs: 1000, maxKeys: 2 }, clock);
    limiter.hit("a");
    clock.advance(10);
    limiter.hit("b");
    clock.advance(1000);
    limiter.hit("a"); // a's window restarts and becomes the newest
    clock.advance(10);

    limiter.hit("c");

    expect(limiter.check("a").allowed).toBe(false);
    expect(limiter.check("b").allowed).toBe(true);
  });

  it("scans for expired windows at most once per second", () => {
    const clock = createFakeClock();
    const limiter = new FixedWindowRateLimiter({ limit: 1, windowMs: 100, maxKeys: 2 }, clock);
    limiter.hit("a");
    limiter.hit("b");
    clock.advance(100);
    limiter.hit("c"); // scan: a and b expired
    limiter.hit("d");
    clock.advance(100);

    limiter.hit("e"); // within a second of the last scan: evicts the oldest instead of scanning

    expect(limiter.size).toBe(2);
    expect(limiter.check("d").allowed).toBe(true);
  });
});
