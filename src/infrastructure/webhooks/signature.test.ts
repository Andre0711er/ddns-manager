import { describe, expect, it } from "vitest";
import {
  DEFAULT_TOLERANCE_SECONDS,
  generateWebhookSecret,
  SECRET_PREFIX,
  signWebhook,
  verifyWebhook,
} from "./signature.js";

/** The example from the Standard Webhooks specification. */
const SPEC = {
  secret: "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
  id: "msg_p5jXN8AQM9LWM0D4loKWxJek",
  timestamp: 1_614_265_330,
  body: '{"test": 2432232314}',
  signature: "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
};

const headers = (signature = SPEC.signature, timestamp = String(SPEC.timestamp)) => ({
  id: SPEC.id,
  timestamp,
  signature,
});

describe("signWebhook", () => {
  it("matches the test vector of the specification", () => {
    expect(signWebhook(SPEC.secret, SPEC)).toBe(SPEC.signature);
  });

  it("accepts the secret without its prefix", () => {
    expect(signWebhook(SPEC.secret.slice(SECRET_PREFIX.length), SPEC)).toBe(SPEC.signature);
  });

  it("refuses an empty secret", () => {
    expect(() => signWebhook("whsec_", SPEC)).toThrow("the webhook secret is empty");
  });
});

describe("verifyWebhook", () => {
  it("accepts the test vector within the tolerance", () => {
    expect(verifyWebhook(SPEC.secret, headers(), SPEC.body, SPEC.timestamp)).toBe(true);
    expect(
      verifyWebhook(SPEC.secret, headers(), SPEC.body, SPEC.timestamp + DEFAULT_TOLERANCE_SECONDS),
    ).toBe(true);
  });

  it("accepts any matching signature of a space-separated list", () => {
    const list = `v1,bm9wZQ== ${SPEC.signature} v2,other`;
    expect(verifyWebhook(SPEC.secret, headers(list), SPEC.body, SPEC.timestamp)).toBe(true);
  });

  it.each([
    ["a changed body", headers(), '{"test": 1}', SPEC.timestamp],
    ["a wrong signature", headers("v1,AAAA"), SPEC.body, SPEC.timestamp],
    ["an old message", headers(), SPEC.body, SPEC.timestamp + DEFAULT_TOLERANCE_SECONDS + 1],
    ["a message from the future", headers(), SPEC.body, SPEC.timestamp - 301],
    [
      "a timestamp that is no number",
      headers(SPEC.signature, "1614265330.5"),
      SPEC.body,
      SPEC.timestamp,
    ],
  ])("rejects %s", (_, given, body, now) => {
    expect(verifyWebhook(SPEC.secret, given, body, now)).toBe(false);
  });
});

describe("generateWebhookSecret", () => {
  it("creates prefixed secrets with 32 random bytes", () => {
    const secret = generateWebhookSecret((size) => Buffer.alloc(size, 1));

    expect(secret).toBe(`whsec_${Buffer.alloc(32, 1).toString("base64")}`);
    expect(generateWebhookSecret()).not.toBe(generateWebhookSecret());
    expect(Buffer.from(generateWebhookSecret().slice(6), "base64")).toHaveLength(32);
  });
});
