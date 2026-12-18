import { domainToASCII, domainToUnicode } from "node:url";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { decodePunycode } from "./punycode.js";

describe("decodePunycode", () => {
  it.each([
    ["bcher-kva", "bücher"],
    ["bcher-KVA", "bücher"],
    ["bro-hoa", "büro"],
    ["55qx5d", "公司"],
    ["e28h", "😀"],
    // RFC 3492, section 7.1, sample (B): simplified Chinese
    ["ihqwcrb4cv8a8dqg056pqjye", "他们为什么不说中文"],
    ["a", "\u0080"],
    ["", ""],
    ["-", ""],
  ])("decodes %j as %j", (input, expected) => {
    expect(decodePunycode(input)).toBe(expected);
  });

  it.each([
    ["zz", "ends in the middle of a variable-length integer"],
    ["-!", "contains a non-digit"],
    ["ü-a", "has a non-ASCII basic code point"],
    ["99999a", "exceeds the last Unicode code point"],
    ["9999999999999999999", "overflows"],
  ])("rejects %j (%s)", (input) => {
    expect(decodePunycode(input)).toBeNull();
  });

  it("agrees with node:url for every label node:url encodes", () => {
    const unicodeChar = fc.constantFrom(
      ..."äöüßéèñçøåæœ公司中文日本語한국어😀ąčęłńśźżкиріл".split(""),
    );
    const label = fc.array(fc.oneof(unicodeChar, fc.constantFrom(..."abcxyz019".split(""))), {
      minLength: 1,
      maxLength: 15,
    });
    fc.assert(
      fc.property(label, (chars) => {
        const ascii = domainToASCII(chars.join(""));
        fc.pre(ascii.startsWith("xn--") && !ascii.includes("."));
        expect(decodePunycode(ascii.slice(4))).toBe(domainToUnicode(ascii));
      }),
      { numRuns: 500 },
    );
  });
});
