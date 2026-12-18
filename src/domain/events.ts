/**
 * Domain events, written to the outbox in the same transaction as the change
 * that caused them and delivered to DNS providers and webhooks afterwards.
 */
import { z } from "zod";
import { normalizeFqdn } from "./hostname.js";
import { type IpFamily, parseIp } from "./ip.js";
import { MAX_TTL, MIN_TTL } from "./records.js";
import { err, ok, type Result } from "./result.js";
import { type IdGenerator, ULID_PATTERN } from "./ulid.js";

export const EVENT_ID_PREFIX = "evt_";

const fqdn = z.string().refine((value) => {
  const normalized = normalizeFqdn(value);
  return normalized.ok && normalized.value === value;
}, "must be a normalized FQDN");

/** Name of a record set: an FQDN, optionally with a leading wildcard label (`*.home.example.com`). */
const WILDCARD_PREFIX = "*.";
const recordName = z.string().refine((value) => {
  const name = value.startsWith(WILDCARD_PREFIX) ? value.slice(WILDCARD_PREFIX.length) : value;
  const normalized = normalizeFqdn(name);
  return normalized.ok && normalized.value === name;
}, "must be a normalized FQDN, optionally prefixed with *.");

const ipText = (family?: IpFamily) =>
  z.string().refine(
    (value) => {
      const ip = parseIp(value);
      return ip !== null && ip.text === value && (family === undefined || ip.family === family);
    },
    `must be a canonical ${family === undefined ? "IP" : `IPv${family}`} address`,
  );

const ttl = z.number().int().min(MIN_TTL).max(MAX_TTL);
const recordType = z.enum(["A", "AAAA", "CNAME"]);
const addressChange = (family: IpFamily) =>
  z.object({ old: ipText(family).nullable(), new: ipText(family).nullable() });

const actor = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("user"),
    id: z.number().int().positive(),
    username: z.string().min(1),
  }),
  z.object({ type: z.literal("system") }),
]);

export const EVENT_SCHEMAS = {
  "host.ip_changed": z
    .object({
      fqdn,
      ttl,
      ipv4: addressChange(4),
      ipv6: addressChange(6),
      source: z.enum(["update-api", "admin-ui", "legacy-import"]),
      callerIp: ipText().nullable(),
      userAgent: z.string().nullable(),
    })
    .refine((data) => data.ipv4.old !== data.ipv4.new || data.ipv6.old !== data.ipv6.new, {
      message: "at least one address must change",
    }),
  "host.created": z.object({
    fqdn,
    ttl,
    ipv4: ipText(4).nullable(),
    ipv6: ipText(6).nullable(),
    actor,
  }),
  "host.updated": z.object({
    fqdn,
    changes: z
      .record(z.string().min(1), z.object({ old: z.json(), new: z.json() }))
      .refine((changes) => Object.keys(changes).length > 0, "must contain at least one change"),
    actor,
  }),
  "host.deleted": z.object({ fqdn, actor }),
  /** Provider, default TTL or wildcards of a domain changed; its records are synced again. */
  "domain.updated": z.object({
    fqdn,
    changes: z
      .record(z.string().min(1), z.object({ old: z.json(), new: z.json() }))
      .refine((changes) => Object.keys(changes).length > 0, "must contain at least one change"),
    actor,
  }),
  "cname.created": z.object({ fqdn, target: fqdn, ttl, actor }),
  "cname.deleted": z.object({ fqdn, target: fqdn, actor }),
  "sync.failed": z.object({
    fqdn: recordName,
    recordType,
    provider: z.string().min(1),
    error: z.string(),
    attempts: z.number().int().positive(),
  }),
  /** Values and TTLs as configured (`expected`) and as found at the provider (`actual`); empty and `null` if absent. A TTL of 0 means the zone default. */
  "dns.drift_detected": z.object({
    fqdn: recordName,
    recordType,
    expected: z.array(z.string()),
    expectedTtl: z.number().int().nonnegative().nullable(),
    actual: z.array(z.string()),
    actualTtl: z.number().int().nonnegative().nullable(),
  }),
  "webhook.test": z.object({ message: z.string() }),
} as const;

export type EventType = keyof typeof EVENT_SCHEMAS;
export const EVENT_TYPES = Object.keys(EVENT_SCHEMAS) as EventType[];

export type EventData<T extends EventType> = z.infer<(typeof EVENT_SCHEMAS)[T]>;

export interface DomainEvent<T extends EventType = EventType> {
  readonly id: string;
  readonly type: T;
  /** ISO 8601 timestamp in UTC. */
  readonly occurredAt: string;
  readonly data: EventData<T>;
}

/** Any event, discriminated by `type`. */
export type AnyDomainEvent = { [T in EventType]: DomainEvent<T> }[EventType];

export interface EventContext {
  readonly now: () => number;
  readonly newId: IdGenerator;
}

/**
 * Creates a validated event. Invalid data is a programming error and throws,
 * so a malformed event can never reach the outbox.
 */
export function createEvent<T extends EventType>(
  type: T,
  data: EventData<T>,
  context: EventContext,
): DomainEvent<T> {
  const validated = EVENT_SCHEMAS[type].parse(data) as EventData<T>;
  return {
    id: `${EVENT_ID_PREFIX}${context.newId()}`,
    type,
    occurredAt: new Date(context.now()).toISOString(),
    data: validated,
  };
}

const envelope = z.object({
  id: z.string().regex(new RegExp(`^${EVENT_ID_PREFIX}${ULID_PATTERN.source.slice(1, -1)}$`)),
  type: z.enum(EVENT_TYPES as [EventType, ...EventType[]]),
  occurredAt: z.iso.datetime(),
  data: z.unknown(),
});

/** Validates a stored event (e.g. read back from the outbox). */
export function parseEvent(input: unknown): Result<AnyDomainEvent, string> {
  const head = envelope.safeParse(input);
  if (!head.success) {
    return err(z.prettifyError(head.error));
  }
  const data = EVENT_SCHEMAS[head.data.type].safeParse(head.data.data);
  if (!data.success) {
    return err(z.prettifyError(data.error));
  }
  return ok({ ...head.data, data: data.data } as AnyDomainEvent);
}
