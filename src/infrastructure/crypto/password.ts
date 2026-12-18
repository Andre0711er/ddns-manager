import { argon2, randomBytes, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { PasswordHasher } from "../../application/ports.js";

const argon2Async = promisify(argon2);

export interface Argon2Params {
  /** Memory in KiB. */
  readonly memory: number;
  readonly passes: number;
  readonly parallelism: number;
  readonly tagLength: number;
  readonly saltLength: number;
}

/** OWASP recommendation: Argon2id, 19 MiB, 2 passes, parallelism 1. */
export const DEFAULT_ARGON2_PARAMS: Argon2Params = {
  memory: 19_456,
  passes: 2,
  parallelism: 1,
  tagLength: 32,
  saltLength: 16,
};

/** Bounds for parameters read from stored hashes, so a crafted hash cannot exhaust memory or CPU. */
const LIMITS = {
  maxMemory: 262_144,
  maxPasses: 10,
  maxParallelism: 16,
  minSalt: 8,
  minTag: 16,
  maxTag: 64,
};

const PHC =
  /^\$argon2id\$v=19\$m=(\d{1,7}),t=(\d{1,2}),p=(\d{1,2})\$([A-Za-z0-9+/]{11,})\$([A-Za-z0-9+/]{22,})$/;

interface CostParams {
  readonly memory: number;
  readonly passes: number;
  readonly parallelism: number;
}

interface ParsedHash extends CostParams {
  readonly salt: Buffer;
  readonly tag: Buffer;
}

const b64 = (buffer: Buffer) => buffer.toString("base64").replace(/=+$/, "");

export function encodePhc(params: CostParams, salt: Buffer, tag: Buffer): string {
  const cost = `m=${params.memory},t=${params.passes},p=${params.parallelism}`;
  return `$argon2id$v=19$${cost}$${b64(salt)}$${b64(tag)}`;
}

/** Parses an Argon2id PHC string; returns null if malformed or outside the safe bounds. */
export function parsePhc(hash: string): ParsedHash | null {
  const match = PHC.exec(hash);
  if (match === null) {
    return null;
  }
  const [, memory, passes, parallelism, salt, tag] = match as unknown as string[];
  const parsed: ParsedHash = {
    memory: Number(memory),
    passes: Number(passes),
    parallelism: Number(parallelism),
    salt: Buffer.from(salt as string, "base64"),
    tag: Buffer.from(tag as string, "base64"),
  };
  const valid =
    parsed.parallelism >= 1 &&
    parsed.parallelism <= LIMITS.maxParallelism &&
    parsed.memory >= 8 * parsed.parallelism &&
    parsed.memory <= LIMITS.maxMemory &&
    parsed.passes >= 1 &&
    parsed.passes <= LIMITS.maxPasses &&
    parsed.salt.length >= LIMITS.minSalt &&
    parsed.tag.length >= LIMITS.minTag &&
    parsed.tag.length <= LIMITS.maxTag;
  return valid ? parsed : null;
}

function derive(
  secret: string,
  salt: Buffer,
  params: CostParams,
  tagLength: number,
): Promise<Buffer> {
  return argon2Async("argon2id", {
    message: secret,
    nonce: salt,
    memory: params.memory,
    passes: params.passes,
    parallelism: params.parallelism,
    tagLength,
  });
}

/** Argon2id from node:crypto; hashes are stored in the PHC string format used by other libraries. */
export function createPasswordHasher(params: Argon2Params = DEFAULT_ARGON2_PARAMS): PasswordHasher {
  let dummy: Promise<string> | null = null;

  const hasher: PasswordHasher = {
    async hash(secret) {
      const salt = randomBytes(params.saltLength);
      const tag = await derive(secret, salt, params, params.tagLength);
      return encodePhc(params, salt, tag);
    },

    async verify(hash, secret) {
      const parsed = parsePhc(hash);
      if (parsed === null) {
        return false;
      }
      const tag = await derive(secret, parsed.salt, parsed, parsed.tag.length);
      return timingSafeEqual(tag, parsed.tag);
    },

    async verifyDummy(secret) {
      dummy ??= hasher.hash("dummy secret for timing equalization");
      await hasher.verify(await dummy, secret);
    },
  };
  return hasher;
}
