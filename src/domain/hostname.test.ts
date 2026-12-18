import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  describeHostnameError,
  type HostnameError,
  isWithinZone,
  MAX_FQDN_LENGTH,
  normalizeFqdn,
  normalizeLabel,
  relativeName,
  splitHostname,
} from "./hostname.js";

const label = (length: number, char = "a") => char.repeat(length);

describe("normalizeFqdn", () => {
  it.each([
    ["home.dyndns.ma-it.net", "home.dyndns.ma-it.net"],
    ["HOME.DynDNS.Example.COM", "home.dyndns.example.com"],
    ["example.com.", "example.com"],
    ["a-b.example.com", "a-b.example.com"],
    ["1.example.com", "1.example.com"],
    ["123.456.example", "123.456.example"],
    ["bücher.example", "xn--bcher-kva.example"],
    ["BÜCHER.de", "xn--bcher-kva.de"],
    ["xn--bcher-kva.example", "xn--bcher-kva.example"],
    ["XN--BCHER-KVA.example", "xn--bcher-kva.example"],
    [`${label(63)}.example`, `${label(63)}.example`],
  ])("accepts %s as %s", (input, expected) => {
    expect(normalizeFqdn(input)).toEqual({ ok: true, value: expected });
  });

  it.each([
    ["", "empty"],
    [".", "empty"],
    ["localhost", "not_fully_qualified"],
    ["example..com", "empty_label"],
    [".example.com", "empty_label"],
    ["example.com..", "empty_label"],
    [`${label(64)}.example`, "label_too_long"],
    ["a_b.example.com", "invalid_characters"],
    ["a b.example.com", "invalid_characters"],
    ["*.example.com", "invalid_characters"],
    ["-a.example.com", "hyphen_at_edge"],
    ["a-.example.com", "hyphen_at_edge"],
    ["1.2.3.4", "numeric_tld"],
    ["example.123", "numeric_tld"],
    ["xn--zz.example", "invalid_idn"],
    ["xn--.example", "hyphen_at_edge"],
    ["xn--abc.example", "invalid_idn"],
    ["a b.bücher.de", "invalid_idn"],
    ["a\u200d.de", "invalid_idn"],
  ])("rejects %j with %s", (input, error) => {
    expect(normalizeFqdn(input)).toEqual({ ok: false, error });
  });

  it("enforces the total length limit", () => {
    const longest = [label(63), label(63), label(63), label(61)].join(".");
    expect(longest).toHaveLength(MAX_FQDN_LENGTH);
    expect(normalizeFqdn(longest)).toEqual({ ok: true, value: longest });
    expect(normalizeFqdn(`a${longest}`)).toEqual({ ok: false, error: "too_long" });
  });

  it("is idempotent", () => {
    const labelArb = fc.stringMatching(/^[a-z0-9]([a-z0-9-]{0,10}[a-z0-9])?$/);
    fc.assert(
      fc.property(
        fc.array(labelArb, { minLength: 1, maxLength: 4 }),
        fc.constantFrom("com", "net", "de"),
        (labels, tld) => {
          const result = normalizeFqdn([...labels, tld].join("."));
          expect(result.ok).toBe(true);
          if (result.ok) {
            expect(normalizeFqdn(result.value)).toEqual(result);
          }
        },
      ),
    );
  });
});

describe("normalizeLabel", () => {
  it.each([
    ["home", "home"],
    ["Office-2", "office-2"],
    ["büro", "xn--bro-hoa"],
    [label(63), label(63)],
  ])("accepts %s as %s", (input, expected) => {
    expect(normalizeLabel(input)).toEqual({ ok: true, value: expected });
  });

  it.each([
    ["", "empty"],
    ["a.b", "invalid_characters"],
    ["a_b", "invalid_characters"],
    ["*", "invalid_characters"],
    ["-home", "hyphen_at_edge"],
    [label(64), "label_too_long"],
    ["xn--zz", "invalid_idn"],
    ["a b ü", "invalid_idn"],
  ])("rejects %j with %s", (input, error) => {
    expect(normalizeLabel(input)).toEqual({ ok: false, error });
  });
});

describe("isWithinZone / relativeName", () => {
  it.each([
    ["home.dyndns.ma-it.net", "ma-it.net", "home.dyndns"],
    ["home.ma-it.net", "ma-it.net", "home"],
    ["ma-it.net", "ma-it.net", "@"],
    ["home.example.org", "ma-it.net", null],
    ["home.notma-it.net", "ma-it.net", null],
  ])("%s in zone %s → %s", (fqdn, zone, expected) => {
    expect(relativeName(fqdn, zone)).toBe(expected);
    expect(isWithinZone(fqdn, zone)).toBe(expected !== null);
  });
});

describe("splitHostname", () => {
  const domains = ["dyndns.ma-it.net", "ma-it.net", "example.org"];

  it("splits off a single host label using the longest matching domain", () => {
    expect(splitHostname("home.dyndns.ma-it.net", domains)).toEqual({
      host: "home",
      domain: "dyndns.ma-it.net",
    });
    expect(splitHostname("www.ma-it.net", domains)).toEqual({ host: "www", domain: "ma-it.net" });
  });

  it.each([
    ["a.b.example.org", "more than one label left"],
    ["example.org", "no host label"],
    ["home.example.com", "unknown domain"],
    ["homedyndns.ma-it.net.evil", "suffix is not a label boundary"],
  ])("returns null for %s (%s)", (fqdn) => {
    expect(splitHostname(fqdn, domains)).toBeNull();
  });

  it("returns null without domains", () => {
    expect(splitHostname("home.example.org", [])).toBeNull();
  });
});

describe("describeHostnameError", () => {
  it.each<[HostnameError, string]>([
    ["empty", "the name is empty"],
    ["too_long", "the name is longer than 253 characters"],
    ["not_fully_qualified", "the name needs at least two labels, e.g. example.com"],
    ["empty_label", "the name contains an empty label (two dots in a row?)"],
    ["label_too_long", "a label is longer than 63 characters"],
    ["invalid_characters", "only letters, digits and hyphens are allowed"],
    ["hyphen_at_edge", "a label must not start or end with a hyphen"],
    ["numeric_tld", "the last label must not be numeric"],
    ["invalid_idn", "the internationalized name is not valid"],
  ])("explains %s", (error, message) => {
    expect(describeHostnameError(error)).toBe(message);
  });
});
