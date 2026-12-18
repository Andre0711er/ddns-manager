import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type IpAddress, parseIp } from "./ip.js";
import {
  cnameRecordSets,
  describeRecordSet,
  diffRecordSets,
  type HostRecordState,
  hostRecordSets,
  isValidTtl,
  MAX_TTL,
  MIN_TTL,
  type RecordSet,
  wildcardName,
} from "./records.js";

function ip(text: string): IpAddress {
  const parsed = parseIp(text);
  if (parsed === null) throw new Error(`test setup: ${text}`);
  return parsed;
}

const host = (overrides: Partial<HostRecordState> = {}): HostRecordState => ({
  fqdn: "home.dyndns.example.com",
  ttl: 60,
  enabled: true,
  ipv4: ip("203.0.113.7"),
  ipv6: ip("2001:db8::1"),
  ipv4Enabled: true,
  ipv6Enabled: true,
  wildcard: false,
  ...overrides,
});

const a = (values: string[], ttl = 60, name = "home.example.com"): RecordSet => ({
  name,
  type: "A",
  ttl,
  values,
});
const aaaa = (values: string[], ttl = 60, name = "home.example.com"): RecordSet => ({
  name,
  type: "AAAA",
  ttl,
  values,
});

describe("isValidTtl", () => {
  it.each([MIN_TTL, 300, 3600, MAX_TTL])("accepts %i", (ttl) => {
    expect(isValidTtl(ttl)).toBe(true);
  });

  it.each([0, 20, MIN_TTL - 1, MAX_TTL + 1, 60.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects %d",
    (ttl) => {
      expect(isValidTtl(ttl)).toBe(false);
    },
  );
});

describe("hostRecordSets", () => {
  it("publishes A and AAAA for a dual-stack host", () => {
    expect(hostRecordSets(host())).toEqual([
      { name: "home.dyndns.example.com", type: "A", ttl: 60, values: ["203.0.113.7"] },
      { name: "home.dyndns.example.com", type: "AAAA", ttl: 60, values: ["2001:db8::1"] },
    ]);
  });

  it("skips families without an address or that are disabled", () => {
    expect(hostRecordSets(host({ ipv6: null })).map((set) => set.type)).toEqual(["A"]);
    expect(hostRecordSets(host({ ipv4: null })).map((set) => set.type)).toEqual(["AAAA"]);
    expect(hostRecordSets(host({ ipv4Enabled: false })).map((set) => set.type)).toEqual(["AAAA"]);
    expect(hostRecordSets(host({ ipv6Enabled: false })).map((set) => set.type)).toEqual(["A"]);
    expect(hostRecordSets(host({ ipv4: null, ipv6: null }))).toEqual([]);
  });

  it("publishes nothing for a disabled host", () => {
    expect(hostRecordSets(host({ enabled: false }))).toEqual([]);
  });

  it("adds wildcard record sets with the same values", () => {
    expect(hostRecordSets(host({ wildcard: true, ipv6: null }))).toEqual([
      { name: "home.dyndns.example.com", type: "A", ttl: 60, values: ["203.0.113.7"] },
      { name: "*.home.dyndns.example.com", type: "A", ttl: 60, values: ["203.0.113.7"] },
    ]);
  });
});

describe("cnameRecordSets", () => {
  it("points the alias at the target", () => {
    expect(
      cnameRecordSets({
        fqdn: "www.example.com",
        target: "home.example.com",
        ttl: 300,
        wildcard: false,
      }),
    ).toEqual([{ name: "www.example.com", type: "CNAME", ttl: 300, values: ["home.example.com"] }]);
  });

  it("adds a wildcard alias when requested", () => {
    expect(
      cnameRecordSets({
        fqdn: "www.example.com",
        target: "home.example.com",
        ttl: 300,
        wildcard: true,
      }).map((set) => set.name),
    ).toEqual(["www.example.com", "*.www.example.com"]);
  });
});

describe("describeRecordSet", () => {
  it("lists the values in sorted order with the TTL", () => {
    expect(describeRecordSet({ ttl: 60, values: ["203.0.113.9", "203.0.113.7"] })).toBe(
      "203.0.113.7 203.0.113.9 (ttl 60)",
    );
  });

  it("gives equal text exactly for equal content", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.ipV4(), { minLength: 1, maxLength: 4 }),
        fc.integer({ min: MIN_TTL, max: MAX_TTL }),
        (values, ttl) => {
          const reversed = describeRecordSet({ ttl, values: [...values].reverse() });
          expect(describeRecordSet({ ttl, values })).toBe(reversed);
          expect(describeRecordSet({ ttl: ttl + 1, values })).not.toBe(reversed);
        },
      ),
    );
  });
});

describe("wildcardName", () => {
  it("prefixes the name with a wildcard label", () => {
    expect(wildcardName("home.example.com")).toBe("*.home.example.com");
  });
});

describe("diffRecordSets", () => {
  it("returns nothing when the state matches, regardless of value order", () => {
    expect(diffRecordSets([a(["1.1.1.1", "2.2.2.2"])], [a(["2.2.2.2", "1.1.1.1"])])).toEqual([]);
  });

  it("upserts missing record sets", () => {
    expect(diffRecordSets([a(["1.1.1.1"]), aaaa(["2001:db8::1"])], [a(["1.1.1.1"])])).toEqual([
      { action: "upsert", recordSet: aaaa(["2001:db8::1"]) },
    ]);
  });

  it("upserts record sets whose values or TTL differ", () => {
    expect(
      diffRecordSets(
        [a(["1.1.1.1"]), aaaa(["2001:db8::1"], 300)],
        [a(["9.9.9.9"]), aaaa(["2001:db8::1"], 60)],
      ),
    ).toEqual([
      { action: "upsert", recordSet: a(["1.1.1.1"]) },
      { action: "upsert", recordSet: aaaa(["2001:db8::1"], 300) },
    ]);
  });

  it("deletes record sets that are no longer wanted, after the upserts", () => {
    expect(
      diffRecordSets(
        [a(["1.1.1.1"], 60, "new.example.com")],
        [aaaa(["2001:db8::1"]), a(["1.1.1.1"])],
      ),
    ).toEqual([
      { action: "upsert", recordSet: a(["1.1.1.1"], 60, "new.example.com") },
      { action: "delete", name: "home.example.com", type: "AAAA" },
      { action: "delete", name: "home.example.com", type: "A" },
    ]);
  });

  it("applying the diff always yields the desired state", () => {
    const recordSet = fc.record({
      name: fc.constantFrom("a.example.com", "b.example.com"),
      type: fc.constantFrom("A" as const, "AAAA" as const, "CNAME" as const),
      ttl: fc.constantFrom(60, 300),
      values: fc.uniqueArray(fc.constantFrom("x", "y", "z"), { minLength: 1, maxLength: 3 }),
    });
    const uniqueSets = fc.uniqueArray(recordSet, {
      selector: (set) => `${set.name} ${set.type}`,
      maxLength: 6,
    });

    fc.assert(
      fc.property(uniqueSets, uniqueSets, (desired, actual) => {
        const state = new Map<string, RecordSet>(
          actual.map((set) => [`${set.name} ${set.type}`, set]),
        );
        for (const change of diffRecordSets(desired, actual)) {
          if (change.action === "upsert")
            state.set(`${change.recordSet.name} ${change.recordSet.type}`, change.recordSet);
          else state.delete(`${change.name} ${change.type}`);
        }
        expect(diffRecordSets(desired, [...state.values()])).toEqual([]);
        expect(state.size).toBe(desired.length);
      }),
    );
  });
});
