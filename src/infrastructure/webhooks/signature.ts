/**
 * Signatures per the Standard Webhooks specification
 * (https://www.standardwebhooks.com): HMAC-SHA256 over `<id>.<timestamp>.<body>`
 * with the base64-decoded part of a `whsec_` secret, sent as `v1,<base64>`.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const SECRET_PREFIX = "whsec_";
const SECRET_BYTES = 32;
/** Receivers should reject messages older or newer than this (replay protection). */
export const DEFAULT_TOLERANCE_SECONDS = 5 * 60;

export function generateWebhookSecret(random = randomBytes): string {
  return `${SECRET_PREFIX}${random(SECRET_BYTES).toString("base64")}`;
}

function secretKey(secret: string): Buffer {
  const encoded = secret.startsWith(SECRET_PREFIX) ? secret.slice(SECRET_PREFIX.length) : secret;
  const key = Buffer.from(encoded, "base64");
  if (key.length === 0) {
    throw new Error("the webhook secret is empty");
  }
  return key;
}

export interface SignedContent {
  readonly id: string;
  /** UNIX time in seconds. */
  readonly timestamp: number;
  readonly body: string;
}

/** The value of the `webhook-signature` header. */
export function signWebhook(secret: string, { id, timestamp, body }: SignedContent): string {
  const digest = createHmac("sha256", secretKey(secret))
    .update(`${id}.${timestamp}.${body}`)
    .digest("base64");
  return `v1,${digest}`;
}

/**
 * Checks a received message: one of the space-separated `v1` signatures must
 * match, and the timestamp must lie within the tolerance of `nowSeconds`.
 */
export function verifyWebhook(
  secret: string,
  headers: { readonly id: string; readonly timestamp: string; readonly signature: string },
  body: string,
  nowSeconds: number,
  toleranceSeconds = DEFAULT_TOLERANCE_SECONDS,
): boolean {
  if (!/^\d+$/.test(headers.timestamp)) {
    return false;
  }
  const timestamp = Number(headers.timestamp);
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return false;
  }
  const expected = Buffer.from(signWebhook(secret, { id: headers.id, timestamp, body }));
  return headers.signature.split(" ").some((candidate) => {
    const given = Buffer.from(candidate);
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}
