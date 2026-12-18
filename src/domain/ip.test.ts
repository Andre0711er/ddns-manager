import { isIP } from "node:net";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  cidrContains,
  classifyIp,
  formatIpv6,
  type IpAddress,
  ipEquals,
  isPublicIp,
  parseCidr,
  parseIp,
} from "./ip.js";

function ip(text: string): IpAddress {
  const parsed = parseIp(text);
  if (parsed === null) throw new Error(`test setup: ${text} is not an IP address`);
  return parsed;
}

/** WHATWG URL serialization of IPv6 hosts follows RFC 5952 compression, so it serves as an oracle. */
function urlCanonicalIpv6(text: string): string {
  return new URL(`http://[${text}]`).hostname.slice(1, -1);
}

const ipv6Bytes = fc.array(fc.integer({ min: 0, max: 255 }), { minLength: 16, maxLength: 16 });
/** Group-structured addresses with many zero groups, to exercise compression. */
const ipv6Groups = fc.array(fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 0xffff })), {
  minLength: 8,
  maxLength: 8,
});
const groupsToBytes = (groups: number[]) => groups.flatMap((g) => [g >> 8, g & 0xff]);
const isMapped = (bytes: number[]) =>
  bytes.slice(0, 10).every((b) => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff;

describe("parseIp – IPv4", () => {
  it.each([
    ["0.0.0.0", [0, 0, 0, 0]],
    ["203.0.113.7", [203, 0, 113, 7]],
    ["255.255.255.255", [255, 255, 255, 255]],
  ])("parses %s", (text, bytes) => {
    expect(parseIp(text)).toEqual({ family: 4, bytes, text });
  });

  it.each([
    "",
    "1.2.3",
    "1.2.3.4.5",
    "256.0.0.1",
    "1.2.3.999",
    "01.2.3.4",
    "1.02.3.4",
    "1.2.3.4 ",
    " 1.2.3.4",
    "1..3.4",
    "1.2.3.-4",
    "1.2.3.+4",
    "a.b.c.d",
    "1.2.3.4/24",
    "0x7f.0.0.1",
    "1e2.0.0.1",
  ])("rejects %j", (text) => {
    expect(parseIp(text)).toBeNull();
  });

  it("round-trips every IPv4 address", () => {
    fc.assert(
      fc.property(fc.ipV4(), (text) => {
        expect(parseIp(text)?.text).toBe(text);
      }),
    );
  });
});

describe("parseIp – IPv6", () => {
  it.each([
    ["::", "::"],
    ["::1", "::1"],
    ["2001:DB8:0:0:1:0:0:1", "2001:db8::1:0:0:1"],
    ["2001:0db8:0000:0000:0000:0000:0000:0001", "2001:db8::1"],
    ["2001:db8::0:1", "2001:db8::1"],
    ["1:0:0:0:0:0:0:0", "1::"],
    ["0:0:1:0:0:0:0:0", "0:0:1::"],
    ["2001:db8:0:1:1:1:1:1", "2001:db8:0:1:1:1:1:1"],
    ["2001:0:0:1:0:0:0:1", "2001:0:0:1::1"],
    ["2001:db8:0:0:1:0:0:0", "2001:db8:0:0:1::"],
    ["2001:db8:0:0:1:0:0:1", "2001:db8::1:0:0:1"],
    ["fe80::1:2.3.4.5", "fe80::1:203:405"],
    ["::1.2.3.4", "::102:304"],
    ["1:2:3:4:5:6:1.2.3.4", "1:2:3:4:5:6:102:304"],
  ])("parses %s as %s", (input, canonical) => {
    expect(parseIp(input)).toMatchObject({ family: 6, text: canonical });
  });

  it.each([
    ["::ffff:203.0.113.7", "203.0.113.7"],
    ["::FFFF:CB00:7107", "203.0.113.7"],
    ["0:0:0:0:0:ffff:1.2.3.4", "1.2.3.4"],
  ])("unwraps IPv4-mapped %s to IPv4", (input, ipv4) => {
    expect(parseIp(input)).toEqual({ family: 4, bytes: ipv4.split(".").map(Number), text: ipv4 });
  });

  it.each([
    "1:2:3:4:5:6:7",
    "1:2:3:4:5:6:7:8:9",
    "1:2:3:4::5:6:7:8",
    "1::2::3",
    ":::",
    ":1:2:3:4:5:6:7",
    "1:2:3:4:5:6:7:",
    "12345::1",
    "g::1",
    "fe80::1%eth0",
    "[::1]",
    " ::1",
    "1.2.3.4::",
    "::1.2.3",
    "::1.2.3.4:5",
    "1:2:3:4:5:6:7:1.2.3.4",
    "::256.1.1.1",
    "0000:0000:0000:0000:0000:0000:0000:0000:0",
  ])("rejects %j", (text) => {
    expect(parseIp(text)).toBeNull();
  });

  it("rejects input longer than any valid IPv6 text before parsing it", () => {
    expect(parseIp("0000:0000:0000:0000:0000:0000:255.255.255.255")).toMatchObject({ family: 6 });
    expect(parseIp(`${"0".repeat(60)}::1`)).toBeNull();
    expect(parseIp(`::${"1:".repeat(5000)}1`)).toBeNull();
  });

  it("formats random addresses exactly like the WHATWG URL serializer (RFC 5952)", () => {
    fc.assert(
      fc.property(fc.oneof(ipv6Bytes, ipv6Groups.map(groupsToBytes)), (bytes) => {
        fc.pre(!isMapped(bytes));
        const text = formatIpv6(bytes);
        expect(text).toBe(urlCanonicalIpv6(text));
        expect(parseIp(text)).toEqual({ family: 6, bytes, text });
      }),
    );
  });

  it("parses every generated IPv6 address and keeps its value", () => {
    fc.assert(
      fc.property(fc.ipV6(), (text) => {
        const parsed = parseIp(text);
        expect(parsed).not.toBeNull();
        if (parsed?.family === 6) {
          expect(parsed.text).toBe(urlCanonicalIpv6(text));
        }
      }),
    );
  });
});

describe("parseIp – agreement with node:net", () => {
  it("accepts exactly what node:net accepts, minus zone IDs", () => {
    const alphabet = "0123456789abcdefABCDEF:.%";
    const candidate = fc.oneof(
      fc.string({ unit: fc.constantFrom(...alphabet), maxLength: 46 }),
      fc.ipV4(),
      fc.ipV6(),
      fc.ipV4Extended(),
    );
    fc.assert(
      fc.property(candidate, (text) => {
        const expected = !text.includes("%") && isIP(text) !== 0;
        expect(parseIp(text) !== null).toBe(expected);
      }),
      { numRuns: 2000 },
    );
  });
});

describe("ipEquals", () => {
  it("compares family and canonical value", () => {
    expect(ipEquals(ip("2001:db8::1"), ip("2001:DB8:0::1"))).toBe(true);
    expect(ipEquals(ip("::ffff:1.2.3.4"), ip("1.2.3.4"))).toBe(true);
    expect(ipEquals(ip("1.2.3.4"), ip("1.2.3.5"))).toBe(false);
    expect(ipEquals(ip("::102:304"), ip("1.2.3.4"))).toBe(false);
  });
});

describe("classifyIp", () => {
  it.each([
    ["1.1.1.1", "public"],
    ["203.0.112.255", "public"],
    ["0.0.0.0", "unspecified"],
    ["0.255.255.255", "unspecified"],
    ["10.0.0.1", "private"],
    ["10.255.255.255", "private"],
    ["100.63.255.255", "public"],
    ["100.64.0.0", "shared"],
    ["100.127.255.255", "shared"],
    ["100.128.0.0", "public"],
    ["127.0.0.1", "loopback"],
    ["169.254.10.1", "link-local"],
    ["172.15.255.255", "public"],
    ["172.16.0.0", "private"],
    ["172.31.255.255", "private"],
    ["172.32.0.0", "public"],
    ["192.0.0.8", "reserved"],
    ["192.0.2.1", "documentation"],
    ["192.168.1.1", "private"],
    ["198.17.255.255", "public"],
    ["198.18.0.1", "reserved"],
    ["198.19.255.255", "reserved"],
    ["198.20.0.0", "public"],
    ["198.51.100.23", "documentation"],
    ["203.0.113.7", "documentation"],
    ["224.0.0.1", "multicast"],
    ["239.255.255.255", "multicast"],
    ["240.0.0.1", "reserved"],
    ["255.255.255.255", "reserved"],
  ])("classifies %s as %s", (text, scope) => {
    expect(classifyIp(ip(text))).toBe(scope);
  });

  it.each([
    ["2a03:4000:4f:626::1", "public"],
    ["2002:cb00:7107::1", "public"],
    ["::", "unspecified"],
    ["::1", "loopback"],
    ["::2", "reserved"],
    ["fe80::1", "link-local"],
    ["febf:ffff::1", "link-local"],
    ["fec0::1", "reserved"],
    ["fc00::1", "unique-local"],
    ["fd12:3456::1", "unique-local"],
    ["ff02::1", "multicast"],
    ["2001:db8::1", "documentation"],
    ["2001:db9::1", "public"],
    ["3fff::1", "documentation"],
    ["3fff:0fff::1", "documentation"],
    ["3fff:1000::1", "public"],
    ["2001::1", "reserved"],
    ["2001:1ff::1", "reserved"],
    ["2001:200::1", "public"],
    ["64:ff9b::1.2.3.4", "reserved"],
    ["100::1", "reserved"],
    ["4000::1", "reserved"],
  ])("classifies %s as %s", (text, scope) => {
    expect(classifyIp(ip(text))).toBe(scope);
  });

  it("isPublicIp is true only for public scope", () => {
    expect(isPublicIp(ip("1.1.1.1"))).toBe(true);
    expect(isPublicIp(ip("2a03:4000::1"))).toBe(true);
    expect(isPublicIp(ip("192.168.0.1"))).toBe(false);
    expect(isPublicIp(ip("fd00::1"))).toBe(false);
  });
});

describe("parseCidr", () => {
  it.each([
    ["172.16.0.0/12", "172.16.0.0/12"],
    ["10.1.2.3/8", "10.0.0.0/8"],
    ["192.168.1.77/31", "192.168.1.76/31"],
    ["203.0.113.7", "203.0.113.7/32"],
    ["0.0.0.0/0", "0.0.0.0/0"],
    ["fd00::1/8", "fd00::/8"],
    ["2001:db8:1234:5678::1/50", "2001:db8:1234:4000::/50"],
    ["2001:db8::1", "2001:db8::1/128"],
    ["::/0", "::/0"],
    ["::ffff:10.0.0.1/8", "10.0.0.0/8"],
  ])("parses %s as %s", (input, text) => {
    expect(parseCidr(input)?.text).toBe(text);
  });

  it.each([
    "",
    "/8",
    "10.0.0.0/",
    "10.0.0.0/33",
    "10.0.0.0/08",
    "10.0.0.0/-1",
    "10.0.0.0/8/8",
    "fd00::/129",
    "nope/8",
    "10.0.0.0/ 8",
  ])("rejects %j", (input) => {
    expect(parseCidr(input)).toBeNull();
  });
});

describe("cidrContains", () => {
  const cidr = (text: string) => {
    const parsed = parseCidr(text);
    if (parsed === null) throw new Error(`test setup: ${text}`);
    return parsed;
  };

  it.each([
    ["172.16.0.0/12", "172.16.0.1", true],
    ["172.16.0.0/12", "172.31.255.255", true],
    ["172.16.0.0/12", "172.32.0.0", false],
    ["203.0.113.7/32", "203.0.113.7", true],
    ["203.0.113.7/32", "203.0.113.8", false],
    ["0.0.0.0/0", "8.8.8.8", true],
    ["0.0.0.0/0", "2001:db8::1", false],
    ["fd00::/8", "fd12::1", true],
    ["fd00::/8", "fe80::1", false],
    ["::/0", "203.0.113.7", false],
    ["10.0.0.0/8", "::ffff:10.1.1.1", true],
  ])("%s contains %s: %s", (range, address, expected) => {
    expect(cidrContains(cidr(range), ip(address))).toBe(expected);
  });
});
