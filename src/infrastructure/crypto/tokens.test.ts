import { describe, expect, it } from "vitest";
import { generatePassword, tokenService } from "./tokens.js";

describe("tokenService", () => {
  it("generates 256-bit tokens and hashes them deterministically", () => {
    const token = tokenService.generate();

    expect(Buffer.from(token, "base64url")).toHaveLength(32);
    expect(tokenService.generate()).not.toBe(token);
    expect(tokenService.hash(token)).toBe(tokenService.hash(token));
    expect(tokenService.hash(token)).not.toBe(token);
    expect(tokenService.hash("abc")).toBe("ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0");
  });
});

describe("generatePassword", () => {
  it("uses base62 characters only", () => {
    expect(generatePassword()).toMatch(/^[0-9A-Za-z]{20}$/);
    expect(generatePassword(32)).toHaveLength(32);
    expect(generatePassword()).not.toBe(generatePassword());
  });

  it("maps every random value to one character", () => {
    let next = 0;
    expect(generatePassword(4, () => next++ * 20)).toBe("0Key");
  });
});
