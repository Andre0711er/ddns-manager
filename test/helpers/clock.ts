import type { Clock } from "../../src/application/ports.js";

export const START = Date.parse("2026-12-18T09:00:00.000Z");

/** A clock that only moves when the test says so. */
export function createFakeClock(
  start = START,
): Clock & { advance(ms: number): void; set(ms: number): void } {
  let current = start;
  return {
    now: () => current,
    advance: (ms) => {
      current += ms;
    },
    set: (ms) => {
      current = ms;
    },
  };
}
