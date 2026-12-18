/**
 * ULIDs (https://github.com/ulid/spec): 48-bit millisecond timestamp plus
 * 80 random bits, Crockford base32, lexicographically sortable by time.
 */

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const MAX_ULID_TIME = 2 ** 48 - 1;
const RANDOM_BYTES = 10;
export const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export type IdGenerator = () => string;

export function encodeUlid(time: number, random: Uint8Array): string {
  if (!Number.isInteger(time) || time < 0 || time > MAX_ULID_TIME) {
    throw new RangeError(
      `ULID time must be an integer between 0 and ${MAX_ULID_TIME}, got ${time}`,
    );
  }
  if (random.length !== RANDOM_BYTES) {
    throw new RangeError(`ULID randomness must be ${RANDOM_BYTES} bytes, got ${random.length}`);
  }

  let timePart = "";
  for (let rest = time, i = 0; i < 10; i++, rest = Math.floor(rest / 32)) {
    timePart = (ALPHABET[rest % 32] as string) + timePart;
  }

  let bits = 0n;
  for (const byte of random) {
    bits = (bits << 8n) | BigInt(byte);
  }
  let randomPart = "";
  for (let i = 0; i < 16; i++, bits >>= 5n) {
    randomPart = (ALPHABET[Number(bits & 31n)] as string) + randomPart;
  }
  return timePart + randomPart;
}

export function decodeUlidTime(ulid: string): number {
  if (!ULID_PATTERN.test(ulid)) {
    throw new RangeError(`not a ULID: ${ulid}`);
  }
  let time = 0;
  for (const char of ulid.slice(0, 10)) {
    time = time * 32 + ALPHABET.indexOf(char);
  }
  return time;
}

/** Builds an ID generator from an injected clock and random source (deterministic in tests). */
export function createUlidGenerator(
  now: () => number,
  randomBytes: (size: number) => Uint8Array,
): IdGenerator {
  return () => encodeUlid(now(), randomBytes(RANDOM_BYTES));
}
