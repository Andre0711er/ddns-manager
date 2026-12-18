/**
 * Encrypts secrets for storage (webhook signing secrets, later TOTP secrets)
 * with AES-256-GCM. The key is derived from DDNS_APP_SECRET with HKDF-SHA256.
 * Sealed format: `v1.<iv>.<ciphertext+tag>`, both base64url.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import type { SecretBox } from "../../application/ports.js";

const VERSION = "v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** Ties a ciphertext to its purpose; a sealed value cannot be moved to another field. */
const DEFAULT_CONTEXT = "secret";

export const MIN_APP_SECRET_LENGTH = 32;

export function createSecretBox(appSecret: string, random = randomBytes): SecretBox {
  if (appSecret.length < MIN_APP_SECRET_LENGTH) {
    throw new Error(`the app secret must have at least ${MIN_APP_SECRET_LENGTH} characters`);
  }
  const key = Buffer.from(hkdfSync("sha256", appSecret, "ddns-manager", "secret-box v1", 32));

  return {
    seal(plaintext, context = DEFAULT_CONTEXT) {
      const iv = random(IV_BYTES);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(Buffer.from(context));
      const sealed = Buffer.concat([
        cipher.update(plaintext, "utf8"),
        cipher.final(),
        cipher.getAuthTag(),
      ]);
      return `${VERSION}.${iv.toString("base64url")}.${sealed.toString("base64url")}`;
    },
    open(sealed, context = DEFAULT_CONTEXT) {
      const [version, ivText, dataText, ...rest] = sealed.split(".");
      if (
        version !== VERSION ||
        ivText === undefined ||
        dataText === undefined ||
        rest.length > 0
      ) {
        throw new Error("cannot decrypt: unknown format");
      }
      const iv = Buffer.from(ivText, "base64url");
      const data = Buffer.from(dataText, "base64url");
      if (iv.length !== IV_BYTES || data.length < TAG_BYTES) {
        throw new Error("cannot decrypt: unknown format");
      }
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, iv);
        decipher.setAAD(Buffer.from(context));
        decipher.setAuthTag(data.subarray(data.length - TAG_BYTES));
        return Buffer.concat([
          decipher.update(data.subarray(0, data.length - TAG_BYTES)),
          decipher.final(),
        ]).toString("utf8");
      } catch (error) {
        throw new Error("cannot decrypt: wrong key or tampered data", { cause: error });
      }
    },
  };
}
