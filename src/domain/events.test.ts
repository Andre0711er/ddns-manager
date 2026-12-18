import { describe, expect, it } from "vitest";
import {
  type AnyDomainEvent,
  createEvent,
  EVENT_TYPES,
  type EventContext,
  type EventData,
  type EventType,
  parseEvent,
} from "./events.js";
import { createUlidGenerator } from "./ulid.js";

const NOW = Date.parse("2026-12-18T09:15:02.118Z");
const context: EventContext = {
  now: () => NOW,
  newId: createUlidGenerator(
    () => NOW,
    () => new Uint8Array(10),
  ),
};
const user = { type: "user", id: 1, username: "admin" } as const;

const validData: { [T in EventType]: EventData<T> } = {
  "host.ip_changed": {
    fqdn: "home.dyndns.ma-it.net",
    ttl: 60,
    ipv4: { old: "198.51.100.23", new: "203.0.113.7" },
    ipv6: { old: null, new: "2001:db8:1234::1" },
    source: "update-api",
    callerIp: "203.0.113.7",
    userAgent: "curl/8.14.1",
  },
  "host.created": {
    fqdn: "home.example.com",
    ttl: 300,
    ipv4: "203.0.113.7",
    ipv6: null,
    actor: user,
  },
  "host.updated": {
    fqdn: "home.example.com",
    changes: { ttl: { old: 60, new: 300 } },
    actor: { type: "system" },
  },
  "host.deleted": { fqdn: "home.example.com", actor: user },
  "domain.updated": {
    fqdn: "dyndns.example.com",
    changes: { provider: { old: "hetzner", new: "dry-run" } },
    actor: user,
  },
  "cname.created": { fqdn: "www.example.com", target: "home.example.com", ttl: 60, actor: user },
  "cname.deleted": { fqdn: "www.example.com", target: "home.example.com", actor: user },
  "sync.failed": {
    fqdn: "home.example.com",
    recordType: "AAAA",
    provider: "hetzner",
    error: "HTTP 503",
    attempts: 6,
  },
  "dns.drift_detected": {
    fqdn: "home.example.com",
    recordType: "A",
    expected: ["203.0.113.7"],
    expectedTtl: 60,
    actual: [],
    actualTtl: null,
  },
  "webhook.test": { message: "Hello from ddns-manager" },
};

describe("createEvent", () => {
  it("covers every event type", () => {
    expect(Object.keys(validData).sort()).toEqual([...EVENT_TYPES].sort());
  });

  it.each(EVENT_TYPES)("creates a %s event with id and timestamp", (type) => {
    const event = createEvent(type, validData[type], context);

    expect(event).toEqual({
      id: "evt_01MA46XWK60000000000000000",
      type,
      occurredAt: "2026-12-18T09:15:02.118Z",
      data: validData[type],
    });
  });

  it.each<[string, EventType, unknown]>([
    ["a non-normalized FQDN", "host.deleted", { fqdn: "Home.Example.com", actor: user }],
    ["a TTL below the minimum", "host.created", { ...validData["host.created"], ttl: 20 }],
    [
      "an IPv6 address in the IPv4 field",
      "host.created",
      { ...validData["host.created"], ipv4: "2001:db8::1" },
    ],
    [
      "a non-canonical IPv6 address",
      "host.created",
      { ...validData["host.created"], ipv6: "2001:DB8::1" },
    ],
    [
      "an invalid caller IP",
      "host.ip_changed",
      { ...validData["host.ip_changed"], callerIp: "nope" },
    ],
    [
      "an IP change without a change",
      "host.ip_changed",
      {
        ...validData["host.ip_changed"],
        ipv4: { old: "1.1.1.1", new: "1.1.1.1" },
        ipv6: { old: null, new: null },
      },
    ],
    ["an empty change set", "host.updated", { ...validData["host.updated"], changes: {} }],
    [
      "an unknown actor type",
      "host.deleted",
      { fqdn: "home.example.com", actor: { type: "robot" } },
    ],
    ["zero attempts", "sync.failed", { ...validData["sync.failed"], attempts: 0 }],
  ])("rejects %s", (_, type, data) => {
    expect(() => createEvent(type, data as never, context)).toThrow();
  });

  it.each<["sync.failed" | "dns.drift_detected"]>([["sync.failed"], ["dns.drift_detected"]])(
    "accepts a wildcard record name in %s",
    (type) => {
      const data = { ...validData[type], fqdn: "*.home.example.com" };
      expect(createEvent(type, data as never, context).data).toEqual(data);
    },
  );

  it.each([["*.Home.example.com"], ["**.home.example.com"], ["home.*.example.com"], ["*"]])(
    "rejects the record name %s",
    (fqdn) => {
      expect(() =>
        createEvent("sync.failed", { ...validData["sync.failed"], fqdn }, context),
      ).toThrow("must be a normalized FQDN, optionally prefixed with *.");
    },
  );

  it("does not accept wildcard names for host events", () => {
    expect(() =>
      createEvent("host.deleted", { fqdn: "*.home.example.com", actor: user }, context),
    ).toThrow("must be a normalized FQDN");
  });

  it("accepts an IPv6 caller and missing user agent", () => {
    const data = { ...validData["host.ip_changed"], callerIp: "2001:db8::9", userAgent: null };
    expect(createEvent("host.ip_changed", data, context).data).toEqual(data);
  });
});

describe("parseEvent", () => {
  it.each(EVENT_TYPES)("round-trips a stored %s event through JSON", (type) => {
    const event = createEvent(type, validData[type], context);

    expect(parseEvent(JSON.parse(JSON.stringify(event)))).toEqual({ ok: true, value: event });
  });

  it("narrows the data by type", () => {
    const result = parseEvent(createEvent("sync.failed", validData["sync.failed"], context));
    const event = result.ok ? (result.value as AnyDomainEvent) : null;

    expect(event?.type === "sync.failed" ? event.data.attempts : null).toBe(6);
  });

  const stored = createEvent("webhook.test", validData["webhook.test"], context);

  it.each<[string, unknown, RegExp]>([
    ["a non-object", "event", /expected object/],
    ["a missing prefix", { ...stored, id: stored.id.slice(4) }, /id/],
    ["a malformed ULID", { ...stored, id: "evt_01MA46XWK6000000000000000I" }, /id/],
    ["an unknown type", { ...stored, type: "host.exploded" }, /type/],
    ["a non-ISO timestamp", { ...stored, occurredAt: "18.12.2026" }, /occurredAt/],
    ["data that does not match the type", { ...stored, type: "host.deleted" }, /fqdn/],
  ])("rejects %s", (_, input, message) => {
    const result = parseEvent(input);

    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.error).toMatch(message);
  });
});
