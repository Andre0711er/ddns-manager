import { ProviderError } from "../../src/application/errors.js";
import type { DnsProvider } from "../../src/application/ports.js";
import type { RecordSet, RecordType } from "../../src/domain/records.js";

export type ProviderCall =
  | { readonly op: "list"; readonly zone: string }
  | { readonly op: "upsert"; readonly zone: string; readonly recordSet: RecordSet }
  | {
      readonly op: "remove";
      readonly zone: string;
      readonly name: string;
      readonly type: RecordType;
    };

/**
 * An in-memory provider that records every call. `failNext` makes the next
 * calls throw, `records` is the current state per zone.
 */
export function createFakeProvider(initial: Record<string, RecordSet[]> = {}) {
  const records = new Map<string, Map<string, RecordSet>>(
    Object.entries(initial).map(([zone, sets]) => [
      zone,
      new Map(sets.map((set) => [`${set.name} ${set.type}`, set])),
    ]),
  );
  const calls: ProviderCall[] = [];
  const failures: Error[] = [];
  const zoneOf = (zone: string) => {
    let sets = records.get(zone);
    if (sets === undefined) {
      sets = new Map();
      records.set(zone, sets);
    }
    return sets;
  };
  const maybeFail = () => {
    const failure = failures.shift();
    if (failure !== undefined) throw failure;
  };

  const provider: DnsProvider = {
    async list(zone) {
      calls.push({ op: "list", zone });
      maybeFail();
      return [...zoneOf(zone).values()];
    },
    async upsert(zone, recordSet) {
      calls.push({ op: "upsert", zone, recordSet });
      maybeFail();
      zoneOf(zone).set(`${recordSet.name} ${recordSet.type}`, recordSet);
    },
    async remove(zone, name, type) {
      calls.push({ op: "remove", zone, name, type });
      maybeFail();
      zoneOf(zone).delete(`${name} ${type}`);
    },
  };

  return {
    provider,
    calls,
    /** Record sets of a zone, sorted by name and type. */
    state: (zone: string) =>
      [...zoneOf(zone).values()].sort((a, b) =>
        `${a.name} ${a.type}`.localeCompare(`${b.name} ${b.type}`),
      ),
    /** Makes the next `count` calls fail with `error`. */
    failNext(count = 1, error: Error = new ProviderError("HTTP 503")) {
      for (let i = 0; i < count; i++) failures.push(error);
    },
    /** Changes a record set behind the application's back. */
    tamper(zone: string, recordSet: RecordSet) {
      zoneOf(zone).set(`${recordSet.name} ${recordSet.type}`, recordSet);
    },
  };
}
