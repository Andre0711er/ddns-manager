import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  createUlidGenerator,
  decodeUlidTime,
  encodeUlid,
  MAX_ULID_TIME,
  ULID_PATTERN,
} from "./ulid.js";

const zeros = new Uint8Array(10);
const ones = new Uint8Array(10).fill(0xff);
const randomness = fc.uint8Array({ minLength: 10, maxLength: 10 });

describe("encodeUlid", () => {
  it("encodes the timestamp from the ULID spec example", () => {
    expect(encodeUlid(1_469_918_176_385, zeros).slice(0, 10)).toBe("01ARYZ6S41");
  });

  it("encodes the extremes", () => {
    expect(encodeUlid(0, zeros)).toBe("00000000000000000000000000");
    expect(encodeUlid(MAX_ULID_TIME, ones)).toBe("7ZZZZZZZZZZZZZZZZZZZZZZZZZ");
  });

  it("maps the randomness bits in order", () => {
    const random = new Uint8Array(10);
    random[9] = 1;
    expect(encodeUlid(0, random)).toBe("00000000000000000000000001");
    random[0] = 0x80;
    expect(encodeUlid(0, random).slice(10)).toBe("G000000000000001");
  });

  it.each([-1, 1.5, MAX_ULID_TIME + 1, Number.NaN])("rejects time %d", (time) => {
    expect(() => encodeUlid(time, zeros)).toThrow(RangeError);
  });

  it.each([0, 9, 11])("rejects %i random bytes", (size) => {
    expect(() => encodeUlid(0, new Uint8Array(size))).toThrow("ULID randomness must be 10 bytes");
  });

  it("always matches the pattern and round-trips the time", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: MAX_ULID_TIME }), randomness, (time, random) => {
        const ulid = encodeUlid(time, random);
        expect(ulid).toMatch(ULID_PATTERN);
        expect(decodeUlidTime(ulid)).toBe(time);
      }),
    );
  });

  it("sorts lexicographically by time", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: MAX_ULID_TIME - 1 }),
        randomness,
        randomness,
        (time, r1, r2) => {
          expect(encodeUlid(time, r1) < encodeUlid(time + 1, r2)).toBe(true);
        },
      ),
    );
  });
});

describe("decodeUlidTime", () => {
  it.each([
    "",
    "01ARYZ6S41",
    "8ZZZZZZZZZZZZZZZZZZZZZZZZZ",
    "01ARYZ6S41000000000000000I",
    "01aryz6s410000000000000000",
  ])("rejects %j", (input) => {
    expect(() => decodeUlidTime(input)).toThrow(RangeError);
  });
});

describe("createUlidGenerator", () => {
  it("uses the injected clock and random source", () => {
    const requested: number[] = [];
    const next = createUlidGenerator(
      () => 1_469_918_176_385,
      (size) => {
        requested.push(size);
        return zeros;
      },
    );

    expect(next()).toBe("01ARYZ6S410000000000000000");
    expect(requested).toEqual([10]);
  });
});
