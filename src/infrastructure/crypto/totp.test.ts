import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  base32Decode,
  base32Encode,
  createRecoveryCodeHasher,
  normalizeRecoveryCode,
  TOTP_PERIOD_S,
  totpAlgorithm,
  totpCode,
  totpStep,
} from "./totp.js";

/** The SHA-1 secret of RFC 6238, appendix B. */
const RFC_KEY = Buffer.from("12345678901234567890", "ascii");
const RFC_SECRET = base32Encode(RFC_KEY);

describe("base32", () => {
  it.each([
    ["", ""],
    ["f", "MY"],
    ["fo", "MZXQ"],
    ["foo", "MZXW6"],
    ["foob", "MZXW6YQ"],
    ["fooba", "MZXW6YTB"],
    ["foobar", "MZXW6YTBOI"],
  ])("encodes %j as %s (RFC 4648 without padding)", (text, encoded) => {
    expect(base32Encode(Buffer.from(text))).toBe(encoded);
    expect(base32Decode(encoded)?.toString()).toBe(text);
  });

  it("decodes lower case, spaces and padding, and refuses other characters", () => {
    expect(base32Decode("mzxw 6ytb oi======")?.toString()).toBe("foobar");
    expect(base32Decode("MZXW1")).toBeNull();
  });

  it("round-trips any bytes", () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 64 }), (bytes) => {
        expect([...(base32Decode(base32Encode(bytes)) as Buffer)]).toEqual([...bytes]);
      }),
    );
  });
});

describe("totpCode", () => {
  // RFC 6238, appendix B (SHA-1), the last 6 of the 8 digits.
  it.each([
    [59, "287082"],
    [1_111_111_109, "081804"],
    [1_111_111_111, "050471"],
    [1_234_567_890, "005924"],
    [2_000_000_000, "279037"],
    [20_000_000_000, "353130"],
  ])("matches the RFC test vector at %i s", (seconds, code) => {
    expect(totpCode(RFC_KEY, totpStep(seconds * 1000))).toBe(code);
  });
});

describe("totpAlgorithm.verify", () => {
  const at = 1_234_567_890 * 1000;
  const step = totpStep(at);

  it("accepts the current code and one period before and after", () => {
    expect(totpAlgorithm.verify(RFC_SECRET, "005924", at, null)).toBe(step);
    expect(totpAlgorithm.verify(RFC_SECRET, "005 924", at, null)).toBe(step);
    const previous = totpCode(RFC_KEY, step - 1);
    const next = totpCode(RFC_KEY, step + 1);
    expect(totpAlgorithm.verify(RFC_SECRET, previous, at, null)).toBe(step - 1);
    expect(totpAlgorithm.verify(RFC_SECRET, next, at, null)).toBe(step + 1);
    expect(totpAlgorithm.verify(RFC_SECRET, totpCode(RFC_KEY, step + 2), at, null)).toBeNull();
  });

  it("refuses a code of a step that was already used", () => {
    expect(totpAlgorithm.verify(RFC_SECRET, "005924", at, step)).toBeNull();
    expect(totpAlgorithm.verify(RFC_SECRET, "005924", at, step - 1)).toBe(step);
    expect(totpAlgorithm.verify(RFC_SECRET, "005924", at + TOTP_PERIOD_S * 1000, step - 1)).toBe(
      step,
    );
  });

  it.each(["", "12345", "1234567", "abcdef", "00592x"])("refuses %j", (code) => {
    expect(totpAlgorithm.verify(RFC_SECRET, code, at, null)).toBeNull();
  });

  it("refuses everything with a broken secret", () => {
    expect(totpAlgorithm.verify("not base32!", "005924", at, null)).toBeNull();
  });
});

describe("totpAlgorithm secrets, URIs and recovery codes", () => {
  it("generates 160-bit secrets", () => {
    const secret = totpAlgorithm.generateSecret();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(base32Decode(secret)).toHaveLength(20);
    expect(totpAlgorithm.generateSecret()).not.toBe(secret);
  });

  it("builds the otpauth URI that authenticator apps read", () => {
    expect(
      totpAlgorithm.uri({ issuer: "ddns-manager", account: "alice smith", secret: RFC_SECRET }),
    ).toBe(
      `otpauth://totp/ddns-manager:alice%20smith?secret=${RFC_SECRET}&issuer=ddns-manager&algorithm=SHA1&digits=6&period=30`,
    );
  });

  it("generates recovery codes without look-alike characters", () => {
    const codes = Array.from({ length: 50 }, () => totpAlgorithm.generateRecoveryCode());
    for (const code of codes) {
      expect(code).toMatch(/^[a-hjkmnp-z2-9]{5}-[a-hjkmnp-z2-9]{5}$/);
    }
    expect(new Set(codes).size).toBe(50);
  });

  it("normalizes typed recovery codes", () => {
    expect(normalizeRecoveryCode(" ABCDE-fgh23 ")).toBe("abcdefgh23");
  });
});

describe("createRecoveryCodeHasher", () => {
  it("hashes under a key from the app secret, ignoring case, spaces and dashes", () => {
    const hash = createRecoveryCodeHasher("a".repeat(32));

    expect(hash("abcde-fgh23")).toBe(hash(" ABCDE FGH23 "));
    expect(hash("abcde-fgh23")).toMatch(/^[\w-]{43}$/);
    expect(hash("abcde-fgh24")).not.toBe(hash("abcde-fgh23"));
    expect(createRecoveryCodeHasher("b".repeat(32))("abcde-fgh23")).not.toBe(hash("abcde-fgh23"));
  });
});
