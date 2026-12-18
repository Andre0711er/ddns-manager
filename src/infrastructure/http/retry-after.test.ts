import { describe, expect, it } from "vitest";
import { parseRetryAfter } from "./retry-after.js";

const now = Date.parse("2026-12-18T09:00:00.000Z");

describe("parseRetryAfter", () => {
  it("reads seconds and HTTP dates", () => {
    expect(parseRetryAfter("15", now)).toBe(15_000);
    expect(parseRetryAfter("Fri, 18 Dec 2026 09:01:00 GMT", now)).toBe(60_000);
    expect(parseRetryAfter("Fri, 18 Dec 2026 08:00:00 GMT", now)).toBe(0);
  });

  it("returns undefined for missing or unusable values", () => {
    expect(parseRetryAfter(null, now)).toBeUndefined();
    expect(parseRetryAfter(undefined, now)).toBeUndefined();
    expect(parseRetryAfter("soon", now)).toBeUndefined();
    expect(parseRetryAfter("-5", now)).toBeUndefined();
  });
});
