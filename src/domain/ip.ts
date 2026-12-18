/**
 * IP address parsing, canonical formatting (RFC 5952) and scope classification.
 * Pure functions only; no I/O.
 */

export type IpFamily = 4 | 6;

export interface IpAddress {
  readonly family: IpFamily;
  /** Network-order bytes: 4 for IPv4, 16 for IPv6. */
  readonly bytes: readonly number[];
  /** Canonical text form (dotted quad for IPv4, RFC 5952 for IPv6). */
  readonly text: string;
}

/** Where an address may be routed; only `public` addresses belong in public DNS by default. */
export type IpScope =
  | "public"
  | "private"
  | "shared"
  | "loopback"
  | "link-local"
  | "unique-local"
  | "documentation"
  | "multicast"
  | "unspecified"
  | "reserved";

const MAX_IPV6_TEXT_LENGTH = 45;
const IPV4_OCTET = /^(?:0|[1-9]\d{0,2})$/;
const IPV6_GROUP = /^[0-9a-fA-F]{1,4}$/;

/**
 * Parses an IPv4 or IPv6 address. IPv4-mapped IPv6 (`::ffff:a.b.c.d`) is returned
 * as IPv4. Zone IDs, brackets, whitespace and octets with leading zeros are rejected.
 */
export function parseIp(input: string): IpAddress | null {
  if (input.includes(":")) {
    const bytes = parseIpv6Bytes(input);
    if (bytes === null) {
      return null;
    }
    return isIpv4Mapped(bytes) ? ipv4FromBytes(bytes.slice(12)) : ipv6FromBytes(bytes);
  }
  const bytes = parseIpv4Bytes(input);
  return bytes === null ? null : ipv4FromBytes(bytes);
}

export function ipEquals(a: IpAddress, b: IpAddress): boolean {
  return a.family === b.family && a.text === b.text;
}

/** Formats 16 bytes as RFC 5952 text: lowercase, no leading zeros, longest zero run compressed. */
export function formatIpv6(bytes: readonly number[]): string {
  const groups = Array.from(
    { length: 8 },
    (_, i) => ((bytes[i * 2] as number) << 8) | (bytes[i * 2 + 1] as number),
  );

  let bestStart = -1;
  let bestLength = 1; // a single zero group is never compressed
  for (let start = 0; start < 8; ) {
    let end = start;
    while (end < 8 && groups[end] === 0) end++;
    if (end - start > bestLength) {
      bestStart = start;
      bestLength = end - start;
    }
    start = end === start ? start + 1 : end;
  }

  const hex = groups.map((group) => group.toString(16));
  if (bestStart === -1) {
    return hex.join(":");
  }
  const head = hex.slice(0, bestStart).join(":");
  const tail = hex.slice(bestStart + bestLength).join(":");
  return `${head}::${tail}`;
}

export function classifyIp(ip: IpAddress): IpScope {
  return ip.family === 4 ? classifyIpv4(ip.bytes) : classifyIpv6(ip.bytes);
}

export function isPublicIp(ip: IpAddress): boolean {
  return classifyIp(ip) === "public";
}

// --- IPv4 -----------------------------------------------------------------

function parseIpv4Bytes(input: string): number[] | null {
  const parts = input.split(".");
  if (parts.length !== 4) {
    return null;
  }
  const bytes: number[] = [];
  for (const part of parts) {
    if (!IPV4_OCTET.test(part)) {
      return null;
    }
    const value = Number(part);
    if (value > 255) {
      return null;
    }
    bytes.push(value);
  }
  return bytes;
}

function ipv4FromBytes(bytes: readonly number[]): IpAddress {
  return { family: 4, bytes: [...bytes], text: bytes.join(".") };
}

type Ipv4Range = readonly [
  scope: IpScope,
  base: readonly [number, number, number, number],
  prefix: number,
];

/** Checked in order; the first match wins. */
const IPV4_RANGES: readonly Ipv4Range[] = [
  ["unspecified", [0, 0, 0, 0], 8],
  ["private", [10, 0, 0, 0], 8],
  ["shared", [100, 64, 0, 0], 10],
  ["loopback", [127, 0, 0, 0], 8],
  ["link-local", [169, 254, 0, 0], 16],
  ["private", [172, 16, 0, 0], 12],
  ["documentation", [192, 0, 2, 0], 24],
  ["reserved", [192, 0, 0, 0], 24],
  ["private", [192, 168, 0, 0], 16],
  ["reserved", [198, 18, 0, 0], 15],
  ["documentation", [198, 51, 100, 0], 24],
  ["documentation", [203, 0, 113, 0], 24],
  ["multicast", [224, 0, 0, 0], 4],
  ["reserved", [240, 0, 0, 0], 4],
];

function classifyIpv4(bytes: readonly number[]): IpScope {
  for (const [scope, base, prefix] of IPV4_RANGES) {
    if (matchesPrefix(bytes, base, prefix)) {
      return scope;
    }
  }
  return "public";
}

// --- IPv6 -----------------------------------------------------------------

function parseIpv6Bytes(input: string): number[] | null {
  if (input.length > MAX_IPV6_TEXT_LENGTH) {
    return null;
  }
  const halves = input.split("::");
  if (halves.length > 2) {
    return null;
  }

  const head = parseGroups(halves[0] as string, halves.length === 1);
  const tail = halves.length === 2 ? parseGroups(halves[1] as string, true) : [];
  if (head === null || tail === null) {
    return null;
  }

  const total = head.length + tail.length;
  if (halves.length === 1 ? total !== 8 : total > 7) {
    return null;
  }
  const groups = [...head, ...Array<number>(8 - total).fill(0), ...tail];
  return groups.flatMap((group) => [group >> 8, group & 0xff]);
}

/**
 * Parses colon-separated groups; the last one may be a dotted IPv4 address
 * (counting as two groups) when `allowEmbeddedIpv4` is set.
 */
function parseGroups(part: string, allowEmbeddedIpv4: boolean): number[] | null {
  if (part === "") {
    return [];
  }
  const items = part.split(":");
  const groups: number[] = [];
  for (const [index, item] of items.entries()) {
    if (allowEmbeddedIpv4 && index === items.length - 1 && item.includes(".")) {
      const ipv4 = parseIpv4Bytes(item);
      if (ipv4 === null) {
        return null;
      }
      groups.push(
        ((ipv4[0] as number) << 8) | (ipv4[1] as number),
        ((ipv4[2] as number) << 8) | (ipv4[3] as number),
      );
    } else if (IPV6_GROUP.test(item)) {
      groups.push(Number.parseInt(item, 16));
    } else {
      return null;
    }
  }
  return groups;
}

function isIpv4Mapped(bytes: readonly number[]): boolean {
  return bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
}

function ipv6FromBytes(bytes: readonly number[]): IpAddress {
  return { family: 6, bytes: [...bytes], text: formatIpv6(bytes) };
}

type Ipv6Range = readonly [scope: IpScope, base: readonly number[], prefix: number];

const ZERO = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

/** Checked in order; the first match wins. Anything outside 2000::/3 is reserved. */
const IPV6_RANGES: readonly Ipv6Range[] = [
  ["unspecified", ZERO, 128],
  ["loopback", [...ZERO.slice(0, 15), 1], 128],
  ["link-local", [0xfe, 0x80], 10],
  ["unique-local", [0xfc, 0x00], 7],
  ["multicast", [0xff, 0x00], 8],
  ["documentation", [0x20, 0x01, 0x0d, 0xb8], 32],
  ["documentation", [0x3f, 0xff], 20],
  ["reserved", [0x20, 0x01, 0x00, 0x00], 23],
];

function classifyIpv6(bytes: readonly number[]): IpScope {
  for (const [scope, base, prefix] of IPV6_RANGES) {
    if (matchesPrefix(bytes, base, prefix)) {
      return scope;
    }
  }
  return matchesPrefix(bytes, [0x20], 3) ? "public" : "reserved";
}

// --- shared ---------------------------------------------------------------

function matchesPrefix(bytes: readonly number[], base: readonly number[], prefix: number): boolean {
  const fullBytes = Math.floor(prefix / 8);
  for (let i = 0; i < fullBytes; i++) {
    if (bytes[i] !== base[i]) {
      return false;
    }
  }
  const remainingBits = prefix % 8;
  if (remainingBits === 0) {
    return true;
  }
  const mask = (0xff << (8 - remainingBits)) & 0xff;
  return ((bytes[fullBytes] as number) & mask) === ((base[fullBytes] as number) & mask);
}

// --- CIDR ranges -------------------------------------------------------------

export interface Cidr {
  readonly network: IpAddress;
  readonly prefix: number;
  /** Canonical text, e.g. `172.16.0.0/12`. */
  readonly text: string;
}

/**
 * Parses `address/prefix`; a bare address is a single-host range (/32 or /128).
 * Host bits after the prefix are cleared, so `10.1.2.3/8` becomes `10.0.0.0/8`.
 */
export function parseCidr(input: string): Cidr | null {
  const slash = input.indexOf("/");
  const address = parseIp(slash === -1 ? input : input.slice(0, slash));
  if (address === null) {
    return null;
  }
  const maxPrefix = address.family === 4 ? 32 : 128;
  const prefixText = slash === -1 ? String(maxPrefix) : input.slice(slash + 1);
  if (!/^(?:0|[1-9]\d{0,2})$/.test(prefixText) || Number(prefixText) > maxPrefix) {
    return null;
  }
  const prefix = Number(prefixText);
  const bytes = address.bytes.map((byte, index) => {
    const bitsInByte = Math.min(Math.max(prefix - index * 8, 0), 8);
    return byte & ((0xff << (8 - bitsInByte)) & 0xff);
  });
  const network = address.family === 4 ? ipv4FromBytes(bytes) : ipv6FromBytes(bytes);
  return { network, prefix, text: `${network.text}/${prefix}` };
}

/** True if `ip` lies in `cidr`; addresses of the other family never match. */
export function cidrContains(cidr: Cidr, ip: IpAddress): boolean {
  return (
    cidr.network.family === ip.family && matchesPrefix(ip.bytes, cidr.network.bytes, cidr.prefix)
  );
}
