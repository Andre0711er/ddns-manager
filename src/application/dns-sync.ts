/**
 * Brings the DNS providers in line with the database: event by event (after an
 * update or an admin change) and periodically for whole zones (reconciler).
 *
 * Only record sets this application manages are ever changed: those the
 * database wants, plus those `sync_state` remembers from earlier. Foreign
 * records in the same zone are left alone.
 */
import type { DnsProviderName, ManagedDomain, SyncState } from "../domain/entities.js";
import { type AnyDomainEvent, createEvent } from "../domain/events.js";
import {
  cnameRecordSets,
  describeRecordSet,
  diffRecordSets,
  hostRecordSets,
  type RecordSet,
  wildcardName,
} from "../domain/records.js";
import type { IdGenerator } from "../domain/ulid.js";
import { ProviderError } from "./errors.js";
import type {
  Clock,
  CnameRepository,
  DnsProvider,
  DomainRepository,
  EventHandler,
  HostRepository,
  OutboxRepository,
  RecordKey,
  ServiceLogger,
  SyncStateRepository,
} from "./ports.js";

/** `dry-run` sends every domain to the dry-run provider, whatever it is configured with. */
export type ProviderMode = "live" | "dry-run";

export interface DnsSyncDependencies {
  readonly repositories: {
    readonly domains: DomainRepository;
    readonly hosts: HostRepository;
    readonly cnames: CnameRepository;
    readonly outbox: OutboxRepository;
    readonly syncState: SyncStateRepository;
  };
  /** The providers that can be used; records of other providers are left alone. */
  readonly providers: ReadonlyMap<DnsProviderName, DnsProvider>;
  readonly mode: ProviderMode;
  readonly clock: Clock;
  readonly newId: IdGenerator;
  readonly logger: ServiceLogger;
}

export interface RecordFailure {
  readonly key: RecordKey;
  readonly message: string;
}

/** How a record set at the provider compares with what the database wants. */
export type RecordStatus = "ok" | "missing" | "different" | "extra";

export interface RecordComparison {
  readonly provider: DnsProviderName;
  readonly zone: string;
  readonly name: string;
  readonly type: RecordSet["type"];
  /** `ok`: as wanted; `missing`/`different`: would be written; `extra`: at a managed name, not wanted. */
  readonly status: RecordStatus;
  /** As the database wants it, e.g. `203.0.113.7 (ttl 60)`; `null` for `extra`. */
  readonly expected: string | null;
  /** As found at the provider; `null` for `missing`. */
  readonly actual: string | null;
}

export interface CompareReport {
  /** Sorted by zone, name and type. */
  readonly records: readonly RecordComparison[];
  /** Zones that could not be listed. */
  readonly failures: readonly {
    readonly provider: DnsProviderName;
    readonly zone: string;
    readonly message: string;
  }[];
}

/** Some record sets could not be synced; the others were. */
export class DnsSyncError extends Error {
  readonly failures: readonly RecordFailure[];
  /** The longest wait a provider asked for, if any. */
  readonly retryAfterMs: number | undefined;

  constructor(failures: readonly RecordFailure[], retryAfterMs: number | undefined) {
    super(failures.map((f) => `${f.key.recordName} ${f.key.recordType}: ${f.message}`).join("; "));
    this.name = "DnsSyncError";
    this.failures = failures;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface ReconcileReport {
  readonly zones: number;
  /** Record sets written or deleted. */
  readonly changes: number;
  /** Record sets that differed although they were recorded as synced. */
  readonly drift: number;
  /** Zones or record sets that could not be reconciled. */
  readonly failures: number;
}

/** A record set the database wants, with where it belongs. */
interface DesiredRecord {
  readonly key: RecordKey;
  readonly zone: string;
  readonly recordSet: RecordSet;
}

/** One record set to bring in line: write `recordSet`, or delete it when `null`. */
interface SyncTask {
  readonly key: RecordKey;
  readonly zone: string;
  readonly recordSet: RecordSet | null;
}

const keyString = (key: RecordKey) => `${key.provider} ${key.recordName} ${key.recordType}`;

/** Names whose records an event may have changed. */
export function affectedNames(event: AnyDomainEvent): string[] {
  switch (event.type) {
    case "host.ip_changed":
    case "host.created":
    case "host.updated":
    case "host.deleted":
    case "cname.created":
    case "cname.deleted":
      return [event.data.fqdn];
    default:
      return [];
  }
}

/** Runs async functions one after another. */
class Mutex {
  #tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(fn);
    this.#tail = result.catch(() => {});
    return result;
  }
}

export class DnsSyncService {
  readonly #deps: DnsSyncDependencies;
  /** Event syncs and reconciler runs never overlap, so neither can write a stale value. */
  readonly #mutex = new Mutex();

  constructor(dependencies: DnsSyncDependencies) {
    this.#deps = dependencies;
  }

  /** The outbox handler: syncs per event and reports `sync.failed` when the dispatcher gives up. */
  handler(): EventHandler {
    return {
      name: "dns",
      handle: (event, signal) => this.syncEvent(event, signal),
      giveUp: (_event, error, attempts) =>
        error instanceof DnsSyncError
          ? error.failures.map((failure) =>
              createEvent(
                "sync.failed",
                {
                  fqdn: failure.key.recordName,
                  recordType: failure.key.recordType,
                  provider: failure.key.provider,
                  error: failure.message,
                  attempts,
                },
                this.#eventContext(),
              ),
            )
          : [],
    };
  }

  /** Brings the records of every name the event touched in line with the database. */
  async syncEvent(event: AnyDomainEvent, signal?: AbortSignal): Promise<void> {
    const names =
      event.type === "domain.updated" ? this.#namesOf(event.data.fqdn) : affectedNames(event);
    for (const fqdn of names) {
      await this.syncName(fqdn, signal);
    }
  }

  /**
   * Syncs the record sets of `fqdn` and `*.fqdn` that are not synced yet.
   * @throws DnsSyncError if some of them failed (the others are synced).
   */
  syncName(fqdn: string, signal?: AbortSignal): Promise<void> {
    return this.#mutex.run(async () => {
      const { syncState } = this.#deps.repositories;
      const tracked = [fqdn, wildcardName(fqdn)].flatMap((name) => syncState.listByName(name));
      const tasks = this.#tasks(this.#desiredForName(fqdn), tracked);

      const failures: RecordFailure[] = [];
      let retryAfterMs: number | undefined;
      for (const task of tasks) {
        const value = task.recordSet === null ? null : describeRecordSet(task.recordSet);
        syncState.setDesired(task.key, task.zone, value);
        if (syncState.find(task.key)?.status === "synced") {
          syncState.forget(task.key);
          continue;
        }
        const failure = await this.#apply(task, signal);
        if (failure !== null) {
          failures.push(failure);
          retryAfterMs = maxDefined(retryAfterMs, failure.retryAfterMs);
        }
      }
      if (failures.length > 0) {
        throw new DnsSyncError(failures, retryAfterMs);
      }
    });
  }

  /**
   * Compares every zone of the domains with the provider (one list call per
   * zone) without changing anything, e.g. to check imported data before going
   * live. Record sets of other names in the zone are not looked at.
   */
  async compare(signal?: AbortSignal): Promise<CompareReport> {
    const records: RecordComparison[] = [];
    const failures: { provider: DnsProviderName; zone: string; message: string }[] = [];
    for (const [providerName, provider] of this.#deps.providers) {
      const zones = new Set(
        this.#deps.repositories.domains
          .list()
          .filter((domain) => this.#providerOf(domain) === providerName)
          .map((domain) => domain.zone),
      );
      for (const zone of [...zones].sort()) {
        let actual: RecordSet[];
        try {
          actual = await provider.list(zone, signal);
        } catch (error) {
          if (signal?.aborted === true) throw error;
          failures.push({ provider: providerName, zone, message: messageOf(error) });
          continue;
        }
        const desired = this.#desiredForZone(providerName, zone);
        const actualByKey = new Map(actual.map((set) => [`${set.name} ${set.type}`, set]));
        const desiredKeys = new Set<string>();
        const entry = (
          name: string,
          type: RecordSet["type"],
          status: RecordStatus,
          expected: RecordSet | undefined,
          found: RecordSet | undefined,
        ): RecordComparison => ({
          provider: providerName,
          zone,
          name,
          type,
          status,
          expected: expected === undefined ? null : describeRecordSet(expected),
          actual: found === undefined ? null : describeRecordSet(found),
        });
        for (const { recordSet } of desired) {
          const key = `${recordSet.name} ${recordSet.type}`;
          desiredKeys.add(key);
          const found = actualByKey.get(key);
          const status =
            found === undefined
              ? "missing"
              : diffRecordSets([recordSet], [found]).length === 0
                ? "ok"
                : "different";
          records.push(entry(recordSet.name, recordSet.type, status, recordSet, found));
        }
        const managed = this.#managedNames(providerName, zone);
        for (const set of actual) {
          if (managed.has(set.name) && !desiredKeys.has(`${set.name} ${set.type}`)) {
            records.push(entry(set.name, set.type, "extra", undefined, set));
          }
        }
      }
    }
    records.sort(
      (a, b) =>
        a.zone.localeCompare(b.zone) ||
        a.name.localeCompare(b.name) ||
        a.type.localeCompare(b.type),
    );
    return { records, failures };
  }

  /**
   * Compares every zone with the provider (one list call per zone) and fixes
   * differences. Differences in record sets recorded as synced are reported as
   * `dns.drift_detected`. A failing zone does not stop the others.
   */
  async reconcile(signal?: AbortSignal): Promise<ReconcileReport> {
    const report = { zones: 0, changes: 0, drift: 0, failures: 0 };
    for (const [providerName, provider] of this.#deps.providers) {
      for (const zone of this.#zonesOf(providerName)) {
        report.zones++;
        try {
          await this.#mutex.run(() =>
            this.#reconcileZone(providerName, provider, zone, report, signal),
          );
        } catch (error) {
          if (signal?.aborted === true) throw error;
          report.failures++;
          this.#deps.logger.warn(
            { provider: providerName, zone, error: messageOf(error) },
            "reconciling zone failed",
          );
        }
      }
    }
    return report;
  }

  async #reconcileZone(
    providerName: DnsProviderName,
    provider: DnsProvider,
    zone: string,
    report: { changes: number; drift: number; failures: number },
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const { syncState, outbox } = this.#deps.repositories;
    const actual = await provider.list(zone, signal);
    const tasks = this.#tasks(
      this.#desiredForZone(providerName, zone),
      syncState.listByZone(providerName, zone),
    );
    const actualByName = new Map(actual.map((set) => [`${set.name} ${set.type}`, set]));

    for (const task of tasks) {
      const desired = task.recordSet === null ? [] : [task.recordSet];
      const found = actualByName.get(`${task.key.recordName} ${task.key.recordType}`);
      const value = task.recordSet === null ? null : describeRecordSet(task.recordSet);
      const before = syncState.find(task.key);
      syncState.setDesired(task.key, zone, value);

      if (diffRecordSets(desired, found === undefined ? [] : [found]).length === 0) {
        syncState.markSynced(task.key, value);
        syncState.forget(task.key);
        continue;
      }
      const drifted = before?.status === "synced" && before.syncedValue === value;
      if (drifted && provider.persistent !== false) {
        report.drift++;
        outbox.append(
          createEvent(
            "dns.drift_detected",
            {
              fqdn: task.key.recordName,
              recordType: task.key.recordType,
              expected: task.recordSet === null ? [] : [...task.recordSet.values],
              expectedTtl: task.recordSet?.ttl ?? null,
              actual: found === undefined ? [] : [...found.values],
              actualTtl: found?.ttl ?? null,
            },
            this.#eventContext(),
          ),
        );
        this.#deps.logger.warn(
          {
            provider: providerName,
            zone,
            name: task.key.recordName,
            type: task.key.recordType,
            expected: value,
            actual: found === undefined ? null : describeRecordSet(found),
          },
          "dns drift detected",
        );
      }
      const failure = await this.#apply(task, signal);
      if (failure === null) {
        report.changes++;
      } else {
        report.failures++;
      }
    }
  }

  /** Writes or deletes one record set and records the outcome; returns the failure, if any. */
  async #apply(
    task: SyncTask,
    signal: AbortSignal | undefined,
  ): Promise<(RecordFailure & { readonly retryAfterMs: number | undefined }) | null> {
    const { syncState } = this.#deps.repositories;
    const { key, zone, recordSet } = task;
    const value = recordSet === null ? null : describeRecordSet(recordSet);
    const details = { provider: key.provider, zone, name: key.recordName, type: key.recordType };
    try {
      const provider = this.#deps.providers.get(key.provider);
      if (provider === undefined) {
        throw new ProviderError(`provider ${key.provider} is not configured`);
      }
      if (recordSet === null) {
        await provider.remove(zone, key.recordName, key.recordType, signal);
      } else {
        await provider.upsert(zone, recordSet, signal);
      }
    } catch (error) {
      if (signal?.aborted === true) throw error;
      const message = messageOf(error);
      syncState.markFailed(key, message);
      this.#deps.logger.warn({ ...details, error: message }, "dns sync failed");
      return {
        key,
        message,
        retryAfterMs: error instanceof ProviderError ? error.retryAfterMs : undefined,
      };
    }
    syncState.markSynced(key, value);
    syncState.forget(key);
    this.#deps.logger.info(
      { ...details, value },
      recordSet === null ? "dns record set deleted" : "dns record set written",
    );
    return null;
  }

  /**
   * Merges what the database wants with what `sync_state` tracks: tracked
   * record sets that are no longer wanted get deleted. Only providers that are
   * configured are included. Deletes come first, because a CNAME cannot be
   * created while other records of its name still exist (and vice versa).
   */
  #tasks(desired: readonly DesiredRecord[], tracked: readonly SyncState[]): SyncTask[] {
    const tasks = new Map<string, SyncTask>();
    for (const row of tracked) {
      if (row.zone !== null && this.#deps.providers.has(row.provider)) {
        const key = {
          provider: row.provider,
          recordName: row.recordName,
          recordType: row.recordType,
        };
        tasks.set(keyString(key), { key, zone: row.zone, recordSet: null });
      }
    }
    for (const record of desired) {
      tasks.set(keyString(record.key), record);
    }
    const all = [...tasks.values()];
    return [...all.filter((t) => t.recordSet === null), ...all.filter((t) => t.recordSet !== null)];
  }

  /** Names of the hosts and CNAMEs (and their wildcards) of the provider's domains in `zone`. */
  #managedNames(provider: DnsProviderName, zone: string): Set<string> {
    const { domains, hosts, cnames } = this.#deps.repositories;
    const inZone = new Map(
      domains
        .list()
        .filter((domain) => domain.zone === zone && this.#providerOf(domain) === provider)
        .map((domain) => [domain.id, domain]),
    );
    const names = new Set<string>();
    for (const entry of [...hosts.list(), ...cnames.list()]) {
      const domain = inZone.get(entry.domainId);
      if (domain !== undefined) {
        names.add(entry.fqdn);
        if (domain.allowWildcard) names.add(wildcardName(entry.fqdn));
      }
    }
    return names;
  }

  /** Names of the hosts and CNAMEs of a domain. */
  #namesOf(domainFqdn: string): string[] {
    const { domains, hosts, cnames } = this.#deps.repositories;
    const domain = domains.findByFqdn(domainFqdn);
    if (domain === null) {
      return [];
    }
    return [...hosts.list(), ...cnames.list()]
      .filter((entry) => entry.domainId === domain.id)
      .map((entry) => entry.fqdn);
  }

  #eventContext() {
    return { now: () => this.#deps.clock.now(), newId: this.#deps.newId };
  }

  #providerOf(domain: ManagedDomain): DnsProviderName {
    return this.#deps.mode === "dry-run" ? "dry-run" : domain.provider;
  }

  #zonesOf(provider: DnsProviderName): string[] {
    const zones = new Set(this.#deps.repositories.syncState.listZones(provider));
    for (const domain of this.#deps.repositories.domains.list()) {
      if (this.#providerOf(domain) === provider) zones.add(domain.zone);
    }
    return [...zones].sort();
  }

  #desiredForName(fqdn: string): DesiredRecord[] {
    const { domains, hosts, cnames } = this.#deps.repositories;
    const host = hosts.findByFqdn(fqdn);
    if (host !== null) {
      const domain = domains.findById(host.domainId) as ManagedDomain;
      return this.#records(domain, hostRecordSets({ ...host, wildcard: domain.allowWildcard }));
    }
    const cname = cnames.findByFqdn(fqdn);
    if (cname !== null) {
      const domain = domains.findById(cname.domainId) as ManagedDomain;
      return this.#records(domain, this.#cnameSets(cname.targetHostId, cname, domain));
    }
    return [];
  }

  #desiredForZone(provider: DnsProviderName, zone: string): DesiredRecord[] {
    const { domains, hosts, cnames } = this.#deps.repositories;
    const inZone = new Map(
      domains
        .list()
        .filter((domain) => domain.zone === zone && this.#providerOf(domain) === provider)
        .map((domain) => [domain.id, domain]),
    );
    const records: DesiredRecord[] = [];
    for (const host of hosts.list()) {
      const domain = inZone.get(host.domainId);
      if (domain !== undefined) {
        records.push(
          ...this.#records(domain, hostRecordSets({ ...host, wildcard: domain.allowWildcard })),
        );
      }
    }
    for (const cname of cnames.list()) {
      const domain = inZone.get(cname.domainId);
      if (domain !== undefined) {
        records.push(...this.#records(domain, this.#cnameSets(cname.targetHostId, cname, domain)));
      }
    }
    return records;
  }

  #cnameSets(
    targetHostId: number,
    cname: { readonly fqdn: string; readonly ttl: number },
    domain: ManagedDomain,
  ): RecordSet[] {
    // The foreign key guarantees the target exists while the CNAME does.
    const target = this.#deps.repositories.hosts.findById(targetHostId) as { fqdn: string };
    return cnameRecordSets({
      fqdn: cname.fqdn,
      target: target.fqdn,
      ttl: cname.ttl,
      wildcard: domain.allowWildcard,
    });
  }

  #records(domain: ManagedDomain, sets: readonly RecordSet[]): DesiredRecord[] {
    const provider = this.#providerOf(domain);
    return sets.map((recordSet) => ({
      key: { provider, recordName: recordSet.name, recordType: recordSet.type },
      zone: domain.zone,
      recordSet,
    }));
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function maxDefined(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.max(a, b);
}
