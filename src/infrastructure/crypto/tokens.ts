import { createHash, randomBytes, randomInt } from "node:crypto";
import type { TokenService } from "../../application/ports.js";

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** Random tokens (256 bits, base64url) and their SHA-256 for storage. */
export const tokenService: TokenService = {
  generate: () => randomBytes(32).toString("base64url"),
  hash: (token) => createHash("sha256").update(token).digest("base64url"),
};

/** A random base62 string without modulo bias; 20 characters carry about 119 bits. */
export function generatePassword(length = 20, pick: (max: number) => number = randomInt): string {
  let result = "";
  for (let i = 0; i < length; i++) {
    result += BASE62[pick(BASE62.length)];
  }
  return result;
}
