/**
 * Desired DNS state per host and the changes needed to reach it.
 * Names are FQDNs without a trailing dot; providers translate them as needed.
 */
import type { IpAddress } from "./ip.js";

export type RecordType = "A" | "AAAA" | "CNAME";

/** Hetzner Cloud DNS does not accept TTLs below 60 seconds. */
export const MIN_TTL = 60;
export const MAX_TTL = 86_400;

export function isValidTtl(ttl: number): boolean {
  return Number.isInteger(ttl) && ttl >= MIN_TTL && ttl <= MAX_TTL;
}

export interface RecordSet {
  readonly name: string;
  readonly type: RecordType;
  readonly ttl: number;
  readonly values: readonly string[];
}

export interface HostRecordState {
  readonly fqdn: string;
  readonly ttl: number;
  readonly enabled: boolean;
  readonly ipv4: IpAddress | null;
  readonly ipv6: IpAddress | null;
  readonly ipv4Enabled: boolean;
  readonly ipv6Enabled: boolean;
  /** Also publish `*.<fqdn>` with the same addresses. */
  readonly wildcard: boolean;
}

export interface CnameRecordState {
  readonly fqdn: string;
  readonly target: string;
  readonly ttl: number;
  readonly wildcard: boolean;
}

/** The record sets a host should have; empty when the host is disabled. */
export function hostRecordSets(host: HostRecordState): RecordSet[] {
  if (!host.enabled) {
    return [];
  }
  const sets: RecordSet[] = [];
  if (host.ipv4Enabled && host.ipv4 !== null) {
    sets.push({ name: host.fqdn, type: "A", ttl: host.ttl, values: [host.ipv4.text] });
  }
  if (host.ipv6Enabled && host.ipv6 !== null) {
    sets.push({ name: host.fqdn, type: "AAAA", ttl: host.ttl, values: [host.ipv6.text] });
  }
  return host.wildcard ? withWildcards(sets, host.fqdn) : sets;
}

export function cnameRecordSets(cname: CnameRecordState): RecordSet[] {
  const sets: RecordSet[] = [
    { name: cname.fqdn, type: "CNAME", ttl: cname.ttl, values: [cname.target] },
  ];
  return cname.wildcard ? withWildcards(sets, cname.fqdn) : sets;
}

function withWildcards(sets: RecordSet[], fqdn: string): RecordSet[] {
  return [...sets, ...sets.map((set) => ({ ...set, name: wildcardName(fqdn) }))];
}

export const RECORD_TYPES: readonly RecordType[] = ["A", "AAAA", "CNAME"];

/** `*.<fqdn>`, the name of the wildcard record set below `fqdn`. */
export function wildcardName(fqdn: string): string {
  return `*.${fqdn}`;
}

/**
 * Text form of a record set's content: values in sorted order and the TTL,
 * e.g. `203.0.113.7 (ttl 60)`. Equal content gives equal text.
 */
export function describeRecordSet(set: Pick<RecordSet, "ttl" | "values">): string {
  return `${[...set.values].sort().join(" ")} (ttl ${set.ttl})`;
}

export type RecordChange =
  | { readonly action: "upsert"; readonly recordSet: RecordSet }
  | { readonly action: "delete"; readonly name: string; readonly type: RecordType };

/**
 * Changes that turn `actual` into `desired`: upserts for missing or different
 * record sets (in `desired` order), then deletes for record sets that are no
 * longer wanted (in `actual` order). Value order does not matter.
 * `actual` must only contain record sets this application manages.
 */
export function diffRecordSets(
  desired: readonly RecordSet[],
  actual: readonly RecordSet[],
): RecordChange[] {
  const actualByKey = new Map(actual.map((set) => [keyOf(set), set]));
  const desiredKeys = new Set(desired.map(keyOf));

  const upserts: RecordChange[] = desired
    .filter((set) => {
      const current = actualByKey.get(keyOf(set));
      return current === undefined || !sameRecordSet(set, current);
    })
    .map((recordSet) => ({ action: "upsert", recordSet }));

  const deletes: RecordChange[] = actual
    .filter((set) => !desiredKeys.has(keyOf(set)))
    .map(({ name, type }) => ({ action: "delete", name, type }));

  return [...upserts, ...deletes];
}

function keyOf(set: Pick<RecordSet, "name" | "type">): string {
  return `${set.name} ${set.type}`;
}

function sameRecordSet(a: RecordSet, b: RecordSet): boolean {
  const sorted = (values: readonly string[]) => [...values].sort().join("\n");
  return a.ttl === b.ttl && sorted(a.values) === sorted(b.values);
}
