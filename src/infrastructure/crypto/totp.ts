/**
 * Time-based one-time passwords (RFC 6238 with HMAC-SHA1, 6 digits, 30 s),
 * the variant every authenticator app supports, and base32 for the secret.
 */
import { createHmac, hkdfSync, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { TotpAlgorithm } from "../../application/ports.js";

export const TOTP_PERIOD_S = 30;
export const TOTP_DIGITS = 6;
/** Codes of the previous and the next period are accepted too (clock drift). */
export const TOTP_WINDOW = 1;

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32[(value << (5 - bits)) & 31];
  }
  return out;
}

/** Decodes base32 (case-insensitive, spaces and padding ignored); `null` if invalid. */
export function base32Decode(text: string): Buffer | null {
  const clean = text.replace(/[\s=]/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const index = BASE32.indexOf(char);
    if (index === -1) return null;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** The code for one time step. */
export function totpCode(key: Buffer, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", key).update(counter).digest();
  const offset = (mac[mac.length - 1] as number) & 0x0f;
  const binary = mac.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, "0");
}

export function totpStep(nowMs: number): number {
  return Math.floor(nowMs / 1000 / TOTP_PERIOD_S);
}

/** Lower case without look-alikes (0/o, 1/l/i); 10 characters carry about 49 bits. */
const RECOVERY_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

export const totpAlgorithm: TotpAlgorithm = {
  generateSecret: () => base32Encode(randomBytes(20)),

  verify(secret, code, nowMs, afterStep) {
    const key = base32Decode(secret);
    const digits = code.replace(/\s/g, "");
    if (key === null || !/^\d{6}$/.test(digits)) {
      return null;
    }
    const now = totpStep(nowMs);
    for (let step = now - TOTP_WINDOW; step <= now + TOTP_WINDOW; step++) {
      if (afterStep !== null && step <= afterStep) continue;
      if (timingSafeEqual(Buffer.from(totpCode(key, step)), Buffer.from(digits))) {
        return step;
      }
    }
    return null;
  },

  uri({ issuer, account, secret }) {
    const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
    const params = new URLSearchParams({
      secret,
      issuer,
      algorithm: "SHA1",
      digits: String(TOTP_DIGITS),
      period: String(TOTP_PERIOD_S),
    });
    return `otpauth://totp/${label}?${params.toString()}`;
  },

  generateRecoveryCode() {
    let code = "";
    for (let i = 0; i < 10; i++) {
      code += RECOVERY_ALPHABET[randomInt(RECOVERY_ALPHABET.length)];
    }
    return `${code.slice(0, 5)}-${code.slice(5)}`;
  },
};

/** A recovery code as typed: lower case, without spaces and dashes. */
export function normalizeRecoveryCode(input: string): string {
  return input.toLowerCase().replace(/[\s-]/g, "");
}

/**
 * Hashes recovery codes with HMAC-SHA-256 under a key derived from the app
 * secret. The codes have about 49 bits; a plain hash in a leaked database could
 * be brute-forced, a keyed one cannot without the app secret.
 */
export function createRecoveryCodeHasher(appSecret: string): (code: string) => string {
  const key = Buffer.from(hkdfSync("sha256", appSecret, "ddns-manager", "recovery codes v1", 32));
  return (code) =>
    createHmac("sha256", key).update(normalizeRecoveryCode(code)).digest("base64url");
}
