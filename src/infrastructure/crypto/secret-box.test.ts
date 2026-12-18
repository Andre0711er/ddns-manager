import { describe, expect, it } from "vitest";
import { createSecretBox, MIN_APP_SECRET_LENGTH } from "./secret-box.js";

const APP_SECRET = "a".repeat(MIN_APP_SECRET_LENGTH);

describe("createSecretBox", () => {
  it("round-trips secrets and uses a fresh IV every time", () => {
    const box = createSecretBox(APP_SECRET);

    const first = box.seal("whsec_c2VjcmV0");
    const second = box.seal("whsec_c2VjcmV0");

    expect(first).toMatch(/^v1\.[\w-]{16}\.[\w-]+$/);
    expect(first).not.toBe(second);
    expect(box.open(first)).toBe("whsec_c2VjcmV0");
    expect(box.open(second)).toBe("whsec_c2VjcmV0");
    expect(first).not.toContain("c2VjcmV0");
  });

  it("is deterministic for a given IV, so the format stays stable", () => {
    const box = createSecretBox(APP_SECRET, (size) => Buffer.alloc(size, 7));

    expect(box.seal("hello")).toBe(box.seal("hello"));
    expect(box.open(box.seal("hello"))).toBe("hello");
  });

  it("refuses another key, another context and tampered data", () => {
    const box = createSecretBox(APP_SECRET);
    const sealed = box.seal("secret", "webhook-secret");
    const [version, iv, data] = sealed.split(".") as [string, string, string];
    const flipped = Buffer.from(data, "base64url");
    flipped[0] = (flipped[0] as number) ^ 1;

    expect(() => createSecretBox("b".repeat(40)).open(sealed, "webhook-secret")).toThrow(
      "cannot decrypt: wrong key or tampered data",
    );
    expect(() => box.open(sealed, "totp-secret")).toThrow("wrong key or tampered data");
    expect(() =>
      box.open(`${version}.${iv}.${flipped.toString("base64url")}`, "webhook-secret"),
    ).toThrow("wrong key or tampered data");
    expect(box.open(sealed, "webhook-secret")).toBe("secret");
  });

  it.each([
    ["v2.AAAA.AAAA"],
    ["v1.AAAA"],
    ["v1.a.b.c"],
    ["v1.AAAAAAAAAAAAAAAA.AAAA"],
    ["v1.AAAA.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"],
  ])("refuses the unknown format %j", (sealed) => {
    expect(() => createSecretBox(APP_SECRET).open(sealed)).toThrow(
      "cannot decrypt: unknown format",
    );
  });

  it("requires a long enough app secret", () => {
    expect(() => createSecretBox("short")).toThrow("at least 32 characters");
  });
});
