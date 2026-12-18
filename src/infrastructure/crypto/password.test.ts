import { argon2Sync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createPasswordHasher, DEFAULT_ARGON2_PARAMS, encodePhc, parsePhc } from "./password.js";

/** Cheap parameters so the tests stay fast; production uses DEFAULT_ARGON2_PARAMS. */
const FAST = { memory: 64, passes: 1, parallelism: 1, tagLength: 32, saltLength: 16 };

describe("node:crypto argon2id", () => {
  it("matches the RFC 9106 test vector (section 5.3)", () => {
    const tag = argon2Sync("argon2id", {
      message: Buffer.alloc(32, 0x01),
      nonce: Buffer.alloc(16, 0x02),
      secret: Buffer.alloc(8, 0x03),
      associatedData: Buffer.alloc(12, 0x04),
      passes: 3,
      memory: 32,
      parallelism: 4,
      tagLength: 32,
    });

    expect(tag.toString("hex")).toBe(
      "0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659",
    );
  });
});

describe("createPasswordHasher", () => {
  it("hashes in PHC format and verifies the right secret only", async () => {
    const hasher = createPasswordHasher(FAST);

    const hash = await hasher.hash("correct horse battery staple");

    expect(hash).toMatch(/^\$argon2id\$v=19\$m=64,t=1,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/);
    expect(await hasher.verify(hash, "correct horse battery staple")).toBe(true);
    expect(await hasher.verify(hash, "correct horse battery stapl")).toBe(false);
    expect(await hasher.verify(hash, "")).toBe(false);
  });

  it("uses a new salt for every hash", async () => {
    const hasher = createPasswordHasher(FAST);

    expect(await hasher.hash("same")).not.toBe(await hasher.hash("same"));
  });

  it("verifies hashes made with other parameters, e.g. after a parameter change", async () => {
    const old = await createPasswordHasher({ ...FAST, memory: 128, passes: 2, tagLength: 16 }).hash(
      "s3cret",
    );

    expect(await createPasswordHasher(FAST).verify(old, "s3cret")).toBe(true);
  });

  it("uses the OWASP parameters by default", async () => {
    const hash = await createPasswordHasher().hash("x");

    expect(hash.startsWith("$argon2id$v=19$m=19456,t=2,p=1$")).toBe(true);
    expect(DEFAULT_ARGON2_PARAMS.saltLength).toBe(16);
  });

  it("returns false for malformed hashes instead of throwing", async () => {
    const hasher = createPasswordHasher(FAST);
    const argon2i = [
      "",
      "argon2i",
      "v=19",
      "m=64,t=1,p=1",
      "c29tZXNhbHQ",
      "abcdefghijklmnopqrstuv",
    ].join("$");

    for (const hash of ["", "plain-text-password", argon2i]) {
      expect(await hasher.verify(hash, "x")).toBe(false);
    }
  });

  it("does comparable work for unknown users", async () => {
    const hasher = createPasswordHasher(FAST);

    await expect(hasher.verifyDummy("anything")).resolves.toBeUndefined();
    await expect(hasher.verifyDummy("again")).resolves.toBeUndefined();
  });
});

describe("parsePhc", () => {
  const salt = Buffer.alloc(16, 1);
  const tag = Buffer.alloc(32, 2);
  const phc = (memory: number, passes: number, parallelism: number, s = salt, t = tag) =>
    encodePhc({ memory, passes, parallelism }, s, t);

  it("round-trips an encoded hash", () => {
    expect(parsePhc(phc(19_456, 2, 1))).toEqual({
      memory: 19_456,
      passes: 2,
      parallelism: 1,
      salt,
      tag,
    });
  });

  it.each([
    ["memory above the limit", phc(262_145, 2, 1)],
    ["memory below 8 KiB per lane", phc(15, 1, 2)],
    ["zero passes", phc(64, 0, 1)],
    ["too many passes", phc(64, 11, 1)],
    ["zero parallelism", phc(64, 1, 0)],
    ["too much parallelism", phc(1024, 1, 17)],
    ["a short salt", phc(64, 1, 1, Buffer.alloc(7, 1))],
    ["a short tag", phc(64, 1, 1, salt, Buffer.alloc(15, 2))],
    ["a long tag", phc(64, 1, 1, salt, Buffer.alloc(65, 2))],
    ["another version", phc(64, 1, 1).replace("v=19", "v=16")],
    ["trailing garbage", `${phc(64, 1, 1)}$x`],
  ])("rejects %s", (_, hash) => {
    expect(parsePhc(hash)).toBeNull();
  });
});
