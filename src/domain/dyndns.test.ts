import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  effectiveAddresses,
  formatUpdateResponse,
  type HostResult,
  MAX_HOSTNAMES_PER_REQUEST,
  parseUpdateRequest,
  type RequestErrorCode,
  type UpdateRequest,
} from "./dyndns.js";
import { type IpAddress, parseIp } from "./ip.js";

const q = (query: string) => new URLSearchParams(query);

function ip(text: string): IpAddress {
  const parsed = parseIp(text);
  if (parsed === null) throw new Error(`test setup: ${text}`);
  return parsed;
}

function parsed(query: string): UpdateRequest {
  const result = parseUpdateRequest(q(query));
  if (!result.ok)
    throw new Error(`expected success, got ${result.error.code}: ${result.error.detail}`);
  return result.value;
}

function failure(query: string) {
  const result = parseUpdateRequest(q(query));
  if (result.ok) throw new Error("expected a failure");
  return result.error;
}

describe("parseUpdateRequest – hostnames", () => {
  it("normalizes a single hostname", () => {
    expect(parsed("hostname=Home.DynDNS.ma-it.net.")).toEqual({
      hostnames: ["home.dyndns.ma-it.net"],
      ipv4: null,
      ipv6: null,
    });
  });

  it("accepts comma-separated and repeated hostnames, de-duplicated in order", () => {
    expect(
      parsed("hostname=b.example.com, a.example.com&hostname=B.example.com,,c.example.com")
        .hostnames,
    ).toEqual(["b.example.com", "a.example.com", "c.example.com"]);
  });

  it.each(["", "hostname=", "hostname=%20,%20", "myip=1.2.3.4"])(
    "reports a missing hostname for %j",
    (query) => {
      expect(failure(query)).toEqual({ code: "notfqdn", detail: "hostname is missing" });
    },
  );

  it.each(["home", "1.2.3.4", "a_b.example.com"])("rejects %s as notfqdn", (hostname) => {
    expect(failure(`hostname=${hostname}`)).toMatchObject({
      code: "notfqdn",
      detail: expect.stringContaining(`"${hostname}" is not a valid FQDN`),
    });
  });

  it(`allows ${MAX_HOSTNAMES_PER_REQUEST} hostnames and rejects more with numhost`, () => {
    const names = (n: number) => Array.from({ length: n }, (_, i) => `h${i}.example.com`).join(",");

    expect(parsed(`hostname=${names(MAX_HOSTNAMES_PER_REQUEST)}`).hostnames).toHaveLength(
      MAX_HOSTNAMES_PER_REQUEST,
    );
    expect(failure(`hostname=${names(MAX_HOSTNAMES_PER_REQUEST + 1)}`)).toEqual({
      code: "numhost",
      detail: "21 hostnames in one request, at most 20 allowed",
    });
  });
});

describe("parseUpdateRequest – addresses", () => {
  const host = "hostname=home.example.com";

  it.each([
    ["myip=203.0.113.7", "203.0.113.7", null],
    ["myip=2001:db8::1", null, "2001:db8::1"],
    ["myip=203.0.113.7,2001:DB8::1", "203.0.113.7", "2001:db8::1"],
    ["myip=2001:db8::1&myip=203.0.113.7", "203.0.113.7", "2001:db8::1"],
    ["myip=203.0.113.7&myipv6=2001:db8::1", "203.0.113.7", "2001:db8::1"],
    ["myipv4=203.0.113.7&ipv6=2001:db8::1", "203.0.113.7", "2001:db8::1"],
    ["ipv4=203.0.113.7&ip6=2001:db8::1", "203.0.113.7", "2001:db8::1"],
    ["myip=::ffff:203.0.113.7", "203.0.113.7", null],
    ["myip=203.0.113.7&myipv4=203.0.113.7", "203.0.113.7", null],
    ["myip=203.0.113.7&myipv6=", "203.0.113.7", null],
    ["myip=&myipv6=", null, null],
    ["myip=%20203.0.113.7%20", "203.0.113.7", null],
  ])("%s → v4 %s, v6 %s", (query, v4, v6) => {
    const request = parsed(`${host}&${query}`);
    expect(request.ipv4?.text ?? null).toBe(v4);
    expect(request.ipv6?.text ?? null).toBe(v6);
  });

  it.each([
    ["myip=1.2.3", 'myip: "1.2.3" is not a valid IP address'],
    ["myip=fe80::1%25eth0", 'myip: "fe80::1%eth0" is not a valid IP address'],
    ["myipv4=2001:db8::1", 'myipv4: "2001:db8::1" is not a valid IPv4 address'],
    ["ipv6=203.0.113.7", 'ipv6: "203.0.113.7" is not a valid IPv6 address'],
    ["ip6=nope", 'ip6: "nope" is not a valid IPv6 address'],
    ["myip=203.0.113.7,203.0.113.8", "conflicting IPv4 addresses 203.0.113.7 and 203.0.113.8"],
    [
      "myip=2001:db8::1&myipv6=2001:db8::2",
      "conflicting IPv6 addresses 2001:db8::1 and 2001:db8::2",
    ],
  ])("rejects %s", (query, detail) => {
    expect(failure(`${host}&${query}`)).toEqual({ code: "badrequest", detail });
  });

  it.each([
    ["myip=<ipaddr>", null, null],
    ["myip=1.2.3&myipv6=2001:db8::1", null, "2001:db8::1"],
    ["myipv4=2001:db8::1&myip=203.0.113.7", "203.0.113.7", null],
    ["ip6=nope&myip=203.0.113.7", "203.0.113.7", null],
  ])("legacy style skips invalid addresses: %s → v4 %s, v6 %s", (query, v4, v6) => {
    const result = parseUpdateRequest(q(`${host}&${query}`), "legacy");

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.ipv4?.text ?? null).toBe(v4);
      expect(result.value.ipv6?.text ?? null).toBe(v6);
    }
  });

  it("legacy style still rejects conflicting valid addresses", () => {
    expect(parseUpdateRequest(q(`${host}&myip=203.0.113.7,203.0.113.8`), "legacy")).toEqual({
      ok: false,
      error: {
        code: "badrequest",
        detail: "conflicting IPv4 addresses 203.0.113.7 and 203.0.113.8",
      },
    });
  });

  it("dyndns2 is the default style", () => {
    expect(parseUpdateRequest(q(`${host}&myip=<ipaddr>`))).toEqual(
      parseUpdateRequest(q(`${host}&myip=<ipaddr>`), "dyndns2"),
    );
    expect(parseUpdateRequest(q(`${host}&myip=<ipaddr>`)).ok).toBe(false);
  });

  it("checks hostnames before addresses", () => {
    expect(failure("myip=nope").code).toBe("notfqdn");
  });

  it("never throws, whatever the query", () => {
    fc.assert(
      fc.property(
        fc.dictionary(fc.constantFrom("hostname", "myip", "myipv4", "ipv6", "ip6"), fc.string()),
        (params) => {
          const result = parseUpdateRequest(new URLSearchParams(params));
          expect(typeof result.ok).toBe("boolean");
        },
      ),
    );
  });
});

describe("effectiveAddresses", () => {
  it("prefers the addresses from the request", () => {
    expect(effectiveAddresses({ ipv4: ip("203.0.113.7"), ipv6: null }, ip("2001:db8::9"))).toEqual({
      ipv4: ip("203.0.113.7"),
      ipv6: null,
    });
    expect(effectiveAddresses({ ipv4: null, ipv6: ip("2001:db8::1") }, ip("198.51.100.1"))).toEqual(
      {
        ipv4: null,
        ipv6: ip("2001:db8::1"),
      },
    );
  });

  it("falls back to the caller's address in its own family", () => {
    expect(effectiveAddresses({ ipv4: null, ipv6: null }, ip("198.51.100.1"))).toEqual({
      ipv4: ip("198.51.100.1"),
      ipv6: null,
    });
    expect(effectiveAddresses({ ipv4: null, ipv6: null }, ip("2001:db8::9"))).toEqual({
      ipv4: null,
      ipv6: ip("2001:db8::9"),
    });
  });
});

describe("formatUpdateResponse", () => {
  const good: HostResult = { code: "good", addresses: [ip("203.0.113.7"), ip("2001:db8::1")] };
  const nochg: HostResult = { code: "nochg", addresses: [ip("203.0.113.7")] };
  const nohost: HostResult = { code: "nohost" };

  it("dyndns2: one line per host with the addresses", () => {
    expect(
      formatUpdateResponse({ kind: "hosts", results: [good, nochg, nohost] }, "dyndns2"),
    ).toEqual({
      status: 200,
      body: "good 203.0.113.7,2001:db8::1\nnochg 203.0.113.7\nnohost\n",
    });
  });

  it("legacy: plain good for any success, including unchanged addresses", () => {
    expect(formatUpdateResponse({ kind: "hosts", results: [good, nochg] }, "legacy")).toEqual({
      status: 200,
      body: "good\n",
    });
  });

  it("legacy: unknown hosts are an authentication failure", () => {
    expect(formatUpdateResponse({ kind: "hosts", results: [good, nohost] }, "legacy")).toEqual({
      status: 401,
      body: "badauth\n",
    });
  });

  it.each<[RequestErrorCode, number, number]>([
    ["badauth", 401, 401],
    ["notfqdn", 200, 400],
    ["numhost", 200, 400],
    ["abuse", 429, 429],
    ["badrequest", 400, 400],
    ["911", 500, 500],
  ])("error %s → %i (dyndns2) / %i (legacy)", (code, dyndns2Status, legacyStatus) => {
    expect(formatUpdateResponse({ kind: "error", code }, "dyndns2")).toEqual({
      status: dyndns2Status,
      body: `${code}\n`,
    });
    expect(formatUpdateResponse({ kind: "error", code }, "legacy")).toEqual({
      status: legacyStatus,
      body: `${code}\n`,
    });
  });
});
