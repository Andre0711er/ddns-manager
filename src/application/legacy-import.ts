/**
 * Import from the database of the Go docker-ddns-server (milestone M8).
 *
 * The import runs in two steps: `plan` works out what to do (and hashes the
 * plain-text update passwords), `apply` writes it in one transaction, with the
 * same events and audit entries as changes in the UI. The import can run again:
 * hosts that exist are brought to the legacy state (addresses, TTL, password),
 * nothing is created twice, and update log entries are imported only once.
 */
import type { DnsProviderName, Host, ManagedDomain } from "../domain/entities.js";
import { createEvent, type EventData } from "../domain/events.js";
import { isWithinZone, normalizeFqdn, normalizeLabel } from "../domain/hostname.js";
import { type IpAddress, isPublicIp, parseIp } from "../domain/ip.js";
import { MAX_TTL, MIN_TTL } from "../domain/records.js";
import { audit, eventActor, SYSTEM } from "./actor.js";
import { ValidationError } from "./errors.js";
import { UPDATE_SECRET_CONTEXT, UPDATE_USERNAME_PATTERN } from "./host-service.js";
import type {
  AuditLogRepository,
  Clock,
  CnameRepository,
  DomainRepository,
  HostRepository,
  NewUpdateLogEntry,
  OutboxRepository,
  PasswordHasher,
  SecretBox,
  SettingsRepository,
  TransactionRunner,
  UpdateLogRepository,
} from "./ports.js";

/** A host of the legacy database (`hosts`, soft-deleted rows left out). */
export interface LegacyHost {
  readonly id: number;
  readonly hostname: string;
  readonly domain: string;
  readonly ip: string | null;
  readonly ttl: number | null;
  /** ISO time of the last update, if known. */
  readonly lastUpdate: string | null;
  readonly userName: string | null;
  /** Stored in plain text by the legacy system. */
  readonly password: string | null;
}

/** A CNAME of the legacy database (`c_names`): a label in the domain of its target host. */
export interface LegacyCname {
  readonly id: number;
  readonly hostname: string;
  readonly targetId: number | null;
  readonly ttl: number | null;
}

/** An entry of the legacy update log (`logs`). */
export interface LegacyLog {
  readonly id: number;
  readonly hostId: number | null;
  readonly ok: boolean;
  readonly message: string;
  readonly sentIp: string | null;
  readonly callerIp: string | null;
  /** ISO time, if known. */
  readonly at: string | null;
  readonly userAgent: string | null;
}

export interface LegacyData {
  readonly hosts: readonly LegacyHost[];
  readonly cnames: readonly LegacyCname[];
  readonly logs: readonly LegacyLog[];
}

export interface ImportOptions {
  /** DNS zone per legacy domain, e.g. `dyndns.ma-it.net` → `ma-it.net`; needed for new domains. */
  readonly zones: ReadonlyMap<string, string>;
  /** Provider of new domains. */
  readonly provider: DnsProviderName;
}

export interface DomainImport {
  readonly fqdn: string;
  readonly zone: string;
  readonly provider: DnsProviderName;
  readonly defaultTtl: number;
}

export type HostImport =
  | {
      readonly kind: "create";
      readonly legacyId: number;
      readonly domainFqdn: string;
      readonly hostname: string;
      readonly fqdn: string;
      readonly ttl: number;
      readonly updateUsername: string;
      readonly secretHash: string;
      /** Encrypted copy of the legacy password; `null` without DDNS_APP_SECRET. */
      readonly secretEnc: string | null;
      readonly address: IpAddress | null;
      readonly addressAt: string | null;
    }
  | {
      readonly kind: "update";
      readonly legacyId: number;
      readonly hostId: number;
      readonly fqdn: string;
      readonly ttl: number | null;
      readonly secretHash: string | null;
      /**
       * Encrypted copy of the legacy password: with a new secret, or to add the
       * missing copy of a secret that matches it.
       */
      readonly secretEnc: string | null;
      /** `true` when the imported address is not public and the host did not allow that yet. */
      readonly allowPrivateIps: true | null;
      readonly address: IpAddress | null;
      readonly addressAt: string | null;
    }
  | { readonly kind: "unchanged"; readonly legacyId: number; readonly fqdn: string };

export interface CnameImport {
  readonly domainFqdn: string;
  readonly hostname: string;
  readonly fqdn: string;
  readonly targetFqdn: string;
  readonly ttl: number;
}

export interface LogImport {
  /** FQDN of the host the entry belongs to; `null` if that host is not imported. */
  readonly hostFqdn: string | null;
  readonly entry: Omit<NewUpdateLogEntry, "hostId">;
  readonly at: string | null;
}

export interface ImportPlan {
  readonly domains: readonly DomainImport[];
  readonly hosts: readonly HostImport[];
  readonly cnames: readonly CnameImport[];
  readonly logs: readonly LogImport[];
  /** Highest legacy log id after the import; later runs start after it. */
  readonly lastLogId: number | null;
  /** Skipped rows and adjusted values, for the operator. */
  readonly notes: readonly string[];
  /**
   * Legacy domains without a usable zone. Such a plan cannot be applied: their
   * update log entries would be imported without their hosts, for good.
   */
  readonly missingZones: readonly string[];
}

export interface ImportResult {
  readonly domainsCreated: number;
  readonly hostsCreated: number;
  readonly hostsUpdated: number;
  readonly cnamesCreated: number;
  readonly logsImported: number;
}

/** Settings key of the highest legacy log id imported so far. */
export const LAST_LOG_ID_KEY = "legacy-import.last-log-id";

export interface LegacyImportDependencies {
  readonly repositories: TransactionRunner & {
    readonly domains: DomainRepository;
    readonly hosts: HostRepository;
    readonly cnames: CnameRepository;
    readonly updateLog: UpdateLogRepository;
    readonly outbox: OutboxRepository;
    readonly settings: SettingsRepository;
    readonly auditLog: AuditLogRepository;
  };
  readonly passwordHasher: PasswordHasher;
  readonly clock: Clock;
  readonly newId: () => string;
  /**
   * Stores an encrypted copy of each imported password, so its client
   * configuration can be shown again. `null` (the default) without DDNS_APP_SECRET.
   */
  readonly secretBox?: SecretBox | null;
}

export class LegacyImportService {
  readonly #deps: LegacyImportDependencies;

  constructor(dependencies: LegacyImportDependencies) {
    this.#deps = dependencies;
  }

  /** Works out the import without writing anything. */
  async plan(data: LegacyData, options: ImportOptions): Promise<ImportPlan> {
    const { repositories } = this.#deps;
    const notes: string[] = [];
    const note = (text: string) => notes.push(text);

    // Domains: the existing ones, plus new ones for which a zone was given.
    const domains = new Map<string, Pick<ManagedDomain, "fqdn" | "defaultTtl">>();
    const newDomains: DomainImport[] = [];
    const legacyDomains = new Map<string, LegacyHost[]>();
    const missingZones: string[] = [];
    for (const host of data.hosts) {
      const fqdn = normalizeFqdn(host.domain.trim());
      if (!fqdn.ok) {
        note(`host ${host.id} (${host.hostname}): invalid domain "${host.domain}", skipped`);
        continue;
      }
      legacyDomains.set(fqdn.value, [...(legacyDomains.get(fqdn.value) ?? []), host]);
    }
    for (const [fqdn, hosts] of legacyDomains) {
      const existing = repositories.domains.findByFqdn(fqdn);
      if (existing !== null) {
        domains.set(fqdn, existing);
        continue;
      }
      const zone = options.zones.get(fqdn);
      if (zone === undefined) {
        note(
          `domain ${fqdn}: no zone given (--zone ${fqdn}=<zone>), its ${hosts.length} host(s) skipped`,
        );
        missingZones.push(fqdn);
        continue;
      }
      const normalizedZone = normalizeFqdn(zone.trim());
      if (!normalizedZone.ok || !isWithinZone(fqdn, normalizedZone.value)) {
        note(
          `domain ${fqdn}: "${zone}" is not a zone containing it, its ${hosts.length} host(s) skipped`,
        );
        missingZones.push(fqdn);
        continue;
      }
      const domain = {
        fqdn,
        zone: normalizedZone.value,
        provider: options.provider,
        defaultTtl: mostCommon(hosts.map((host) => clampTtl(host.ttl))),
      };
      newDomains.push(domain);
      domains.set(fqdn, domain);
    }

    // Hosts.
    const hostImports: HostImport[] = [];
    const fqdnOfLegacyHost = new Map<number, string>();
    const seen = { names: new Set<string>(), usernames: new Set<string>() };
    for (const [domainFqdn, legacyHosts] of legacyDomains) {
      const domain = domains.get(domainFqdn);
      if (domain === undefined) continue;
      for (const legacy of legacyHosts) {
        const planned = await this.#planHost(legacy, domain, seen, note);
        if (planned !== null) {
          seen.names.add(planned.fqdn);
          hostImports.push(planned);
          fqdnOfLegacyHost.set(legacy.id, planned.fqdn);
        }
      }
    }

    // CNAMEs: a label in the domain of the target host.
    const cnameImports: CnameImport[] = [];
    const plannedNames = new Set(hostImports.map((host) => host.fqdn));
    for (const legacy of data.cnames) {
      const targetFqdn =
        legacy.targetId === null ? undefined : fqdnOfLegacyHost.get(legacy.targetId);
      const label = normalizeLabel(legacy.hostname.trim());
      if (targetFqdn === undefined || !label.ok) {
        note(
          `CNAME ${legacy.id} (${legacy.hostname}): ${label.ok ? "target host not imported" : "invalid name"}, skipped`,
        );
        continue;
      }
      const domainFqdn = targetFqdn.slice(targetFqdn.indexOf(".") + 1);
      const fqdn = `${label.value}.${domainFqdn}`;
      const existing = repositories.cnames.findByFqdn(fqdn);
      if (existing !== null) {
        const target = repositories.hosts.findById(existing.targetHostId);
        if (target?.fqdn !== targetFqdn) {
          note(`CNAME ${fqdn}: exists with another target, left as it is`);
        }
        continue;
      }
      if (plannedNames.has(fqdn) || repositories.hosts.findByFqdn(fqdn) !== null) {
        note(`CNAME ${fqdn}: the name is used by a host, skipped`);
        continue;
      }
      plannedNames.add(fqdn);
      cnameImports.push({
        domainFqdn,
        hostname: label.value,
        fqdn,
        targetFqdn,
        ttl: clampTtl(legacy.ttl, (adjusted) =>
          note(`CNAME ${fqdn}: TTL ${legacy.ttl} → ${adjusted}`),
        ),
      });
    }

    // Update log: only entries newer than the last import.
    const lastImported = Number(repositories.settings.get(LAST_LOG_ID_KEY) ?? 0);
    const newLogs = data.logs.filter((log) => log.id > lastImported);
    const logs = newLogs.map((log): LogImport => {
      const sent = log.sentIp === null ? null : parseIp(log.sentIp.trim());
      return {
        hostFqdn: log.hostId === null ? null : (fqdnOfLegacyHost.get(log.hostId) ?? null),
        at: log.at,
        entry: {
          result: log.ok ? "good" : "badrequest",
          message: `legacy: ${log.message}`.slice(0, 500),
          sentIpv4: sent?.family === 4 ? sent.text : null,
          sentIpv6: sent?.family === 6 ? sent.text : null,
          callerIp: log.callerIp === null ? null : (parseIp(log.callerIp.trim())?.text ?? null),
          userAgent: log.userAgent,
        },
      };
    });

    return {
      domains: newDomains,
      hosts: hostImports,
      cnames: cnameImports,
      logs,
      lastLogId: newLogs.reduce((max, log) => Math.max(max, log.id), lastImported) || null,
      notes,
      missingZones,
    };
  }

  /** Writes the plan in one transaction. @throws ValidationError if domains lack a zone */
  apply(plan: ImportPlan): ImportResult {
    if (plan.missingZones.length > 0) {
      throw new ValidationError(
        `give the DNS zone of ${plan.missingZones.join(", ")} with --zone <domain>=<zone>; nothing was imported`,
      );
    }
    const { repositories } = this.#deps;
    const { domains, hosts, cnames, outbox, updateLog, settings, auditLog } = repositories;
    const actor = eventActor(SYSTEM);
    return repositories.transaction(() => {
      for (const domain of plan.domains) {
        const created = domains.create({ ...domain, allowWildcard: false });
        audit(auditLog, SYSTEM, "domain.created", "domain", created.id, {
          fqdn: created.fqdn,
          zone: created.zone,
          provider: created.provider,
          defaultTtl: created.defaultTtl,
          source: "legacy-import",
        });
      }

      let hostsCreated = 0;
      let hostsUpdated = 0;
      for (const item of plan.hosts) {
        if (item.kind === "create") {
          const domain = domains.findByFqdn(item.domainFqdn) as ManagedDomain;
          const host = hosts.create({
            domainId: domain.id,
            hostname: item.hostname,
            ttl: item.ttl,
            updateUsername: item.updateUsername,
            updateSecretHash: item.secretHash,
            updateSecretEnc: item.secretEnc,
            ...addressFields(item.address),
            allowPrivateIps: item.address !== null && !isPublicIp(item.address),
            ...(item.addressAt === null ? {} : { addressesUpdatedAt: item.addressAt }),
          });
          outbox.append(
            this.#event("host.created", {
              fqdn: host.fqdn,
              ttl: host.ttl,
              ipv4: host.ipv4?.text ?? null,
              ipv6: host.ipv6?.text ?? null,
              actor,
            }),
          );
          audit(auditLog, SYSTEM, "host.created", "host", host.id, {
            fqdn: host.fqdn,
            updateUsername: host.updateUsername,
            source: "legacy-import",
          });
          hostsCreated++;
        } else if (item.kind === "update") {
          this.#updateHost(item);
          hostsUpdated++;
        }
      }

      for (const item of plan.cnames) {
        const domain = domains.findByFqdn(item.domainFqdn) as ManagedDomain;
        const target = hosts.findByFqdn(item.targetFqdn) as Host;
        const cname = cnames.create({
          domainId: domain.id,
          hostname: item.hostname,
          targetHostId: target.id,
          ttl: item.ttl,
        });
        outbox.append(
          this.#event("cname.created", {
            fqdn: cname.fqdn,
            target: target.fqdn,
            ttl: cname.ttl,
            actor,
          }),
        );
        audit(auditLog, SYSTEM, "cname.created", "cname", cname.id, {
          fqdn: cname.fqdn,
          target: target.fqdn,
          source: "legacy-import",
        });
      }

      for (const log of plan.logs) {
        const hostId = log.hostFqdn === null ? null : (hosts.findByFqdn(log.hostFqdn) as Host).id;
        updateLog.append({ ...log.entry, hostId }, log.at ?? undefined);
      }
      if (plan.lastLogId !== null) {
        settings.set(LAST_LOG_ID_KEY, String(plan.lastLogId));
      }

      const result: ImportResult = {
        domainsCreated: plan.domains.length,
        hostsCreated,
        hostsUpdated,
        cnamesCreated: plan.cnames.length,
        logsImported: plan.logs.length,
      };
      audit(auditLog, SYSTEM, "legacy.imported", "import", null, { ...result });
      return result;
    });
  }

  async #planHost(
    legacy: LegacyHost,
    domain: Pick<ManagedDomain, "fqdn" | "defaultTtl">,
    /** Names and update usernames of hosts planned so far. */
    seen: { readonly names: Set<string>; readonly usernames: Set<string> },
    note: (text: string) => void,
  ): Promise<HostImport | null> {
    const { hosts, cnames } = this.#deps.repositories;
    const label = normalizeLabel(legacy.hostname.trim());
    const fqdn = label.ok ? normalizeFqdn(`${label.value}.${domain.fqdn}`) : label;
    if (!label.ok || !fqdn.ok) {
      note(`host ${legacy.id} (${legacy.hostname}): invalid name, skipped`);
      return null;
    }
    const name = fqdn.value;
    if (seen.names.has(name)) {
      note(`host ${legacy.id} (${name}): listed more than once, skipped`);
      return null;
    }
    const password = legacy.password ?? "";
    if (password === "") {
      note(`host ${name}: no update password, skipped`);
      return null;
    }
    const address = parseAddress(legacy, name, note);
    const ttl = clampTtl(legacy.ttl ?? domain.defaultTtl, (adjusted) =>
      note(`host ${name}: TTL ${legacy.ttl} → ${adjusted}`),
    );

    const existing = hosts.findByFqdn(name);
    if (existing !== null) {
      if (existing.updateUsername !== legacy.userName) {
        note(`host ${name}: the update username differs from the legacy one, left as it is`);
      }
      // The legacy password replaces the secret only if that came from an import:
      // a secret made in the new UI is newer than anything in the legacy database.
      const passwordMatches = await this.#deps.passwordHasher.verify(
        existing.updateSecretHash,
        password,
      );
      const takePassword = !passwordMatches && this.#secretIsImported(existing.id);
      if (!passwordMatches && !takePassword) {
        note(`host ${name}: the update secret was changed here, kept`);
      }
      // Likewise, an address is only taken if the legacy one is newer.
      const family = address?.family === 6 ? "ipv6" : "ipv4";
      const current = existing[family];
      const currentAt = existing[family === "ipv4" ? "ipv4UpdatedAt" : "ipv6UpdatedAt"];
      const differs = address !== null && current?.text !== address.text;
      const newer =
        current === null ||
        (legacy.lastUpdate !== null && (currentAt === null || legacy.lastUpdate > currentAt));
      if (differs && !newer) {
        note(`host ${name}: the address here is newer than the legacy one, kept`);
      }
      const takeAddress = differs && newer ? address : null;
      const allowPrivateIps =
        takeAddress !== null && !isPublicIp(takeAddress) && !existing.allowPrivateIps ? true : null;
      // A matching secret without a stored copy (imported without DDNS_APP_SECRET) gets one now.
      const addCopy = passwordMatches && existing.updateSecretEnc === null;
      const secretEnc = takePassword || addCopy ? this.#seal(password) : null;
      if (!takePassword && secretEnc === null && takeAddress === null && existing.ttl === ttl) {
        return { kind: "unchanged", legacyId: legacy.id, fqdn: name };
      }
      return {
        kind: "update",
        legacyId: legacy.id,
        hostId: existing.id,
        fqdn: name,
        ttl: existing.ttl === ttl ? null : ttl,
        secretHash: takePassword ? await this.#deps.passwordHasher.hash(password) : null,
        secretEnc,
        allowPrivateIps,
        address: takeAddress,
        addressAt: legacy.lastUpdate,
      };
    }

    const updateUsername = (legacy.userName ?? "").trim();
    if (!UPDATE_USERNAME_PATTERN.test(updateUsername)) {
      note(`host ${name}: unusable update username "${legacy.userName ?? ""}", skipped`);
      return null;
    }
    if (seen.usernames.has(updateUsername) || hosts.findByUpdateUsername(updateUsername) !== null) {
      note(`host ${name}: the update username ${updateUsername} is used by another host, skipped`);
      return null;
    }
    if (cnames.findByFqdn(name) !== null) {
      note(`host ${name}: the name is used by a CNAME, skipped`);
      return null;
    }
    seen.usernames.add(updateUsername);
    return {
      kind: "create",
      legacyId: legacy.id,
      domainFqdn: domain.fqdn,
      hostname: label.value,
      fqdn: name,
      ttl,
      updateUsername,
      secretHash: await this.#deps.passwordHasher.hash(password),
      secretEnc: this.#seal(password),
      address,
      addressAt: address === null ? null : legacy.lastUpdate,
    };
  }

  #updateHost(item: Extract<HostImport, { kind: "update" }>): void {
    const { hosts, outbox, auditLog } = this.#deps.repositories;
    const before = hosts.findById(item.hostId) as Host;
    const changes = {
      ...(item.ttl === null ? {} : { ttl: item.ttl }),
      ...(item.secretHash === null ? {} : { updateSecretHash: item.secretHash }),
      ...(item.secretEnc === null ? {} : { updateSecretEnc: item.secretEnc }),
      ...(item.allowPrivateIps === null ? {} : { allowPrivateIps: true }),
    };
    let after = Object.keys(changes).length === 0 ? before : hosts.update(item.hostId, changes);
    if (item.ttl !== null || item.allowPrivateIps !== null) {
      const diff = {
        ...(item.ttl === null ? {} : { ttl: { old: before.ttl, new: item.ttl } }),
        ...(item.allowPrivateIps === null ? {} : { allowPrivateIps: { old: false, new: true } }),
      };
      outbox.append(
        this.#event("host.updated", { fqdn: after.fqdn, changes: diff, actor: eventActor(SYSTEM) }),
      );
      audit(auditLog, SYSTEM, "host.updated", "host", after.id, {
        ...diff,
        source: "legacy-import",
      });
    }
    if (item.secretHash !== null) {
      audit(auditLog, SYSTEM, "host.secret_regenerated", "host", after.id, {
        source: "legacy-import",
      });
    }
    if (item.address !== null) {
      const family = item.address.family === 4 ? "ipv4" : "ipv6";
      after = hosts.setAddresses(
        item.hostId,
        { [family]: item.address },
        item.addressAt ?? undefined,
      );
      const unchanged = (value: IpAddress | null) => ({
        old: value?.text ?? null,
        new: value?.text ?? null,
      });
      const change = { old: before[family]?.text ?? null, new: item.address.text };
      outbox.append(
        this.#event("host.ip_changed", {
          fqdn: after.fqdn,
          ttl: after.ttl,
          ipv4: family === "ipv4" ? change : unchanged(before.ipv4),
          ipv6: family === "ipv6" ? change : unchanged(before.ipv6),
          source: "legacy-import",
          callerIp: null,
          userAgent: null,
        }),
      );
    }
  }

  #seal(password: string): string | null {
    const box = this.#deps.secretBox ?? null;
    return box === null ? null : box.seal(password, UPDATE_SECRET_CONTEXT);
  }

  /** Whether the host's current update secret was set by an import (not in the UI). */
  #secretIsImported(hostId: number): boolean {
    const latest = this.#deps.repositories.auditLog.latest("host", String(hostId), [
      "host.created",
      "host.secret_regenerated",
    ]);
    return latest?.diff?.["source"] === "legacy-import";
  }

  #event<T extends Parameters<typeof createEvent>[0]>(type: T, data: EventData<T>) {
    return createEvent(type, data, { now: () => this.#deps.clock.now(), newId: this.#deps.newId });
  }
}

function addressFields(address: IpAddress | null): { ipv4?: IpAddress; ipv6?: IpAddress } {
  if (address === null) return {};
  return address.family === 4 ? { ipv4: address } : { ipv6: address };
}

function parseAddress(
  legacy: LegacyHost,
  name: string,
  note: (text: string) => void,
): IpAddress | null {
  const text = (legacy.ip ?? "").trim();
  if (text === "") return null;
  const address = parseIp(text);
  if (address === null) {
    note(`host ${name}: invalid address "${text}" not imported`);
  }
  return address;
}

/** A TTL within the allowed range; reports a value that had to change. */
function clampTtl(ttl: number | null, adjusted?: (value: number) => void): number {
  const value = Math.min(Math.max(ttl ?? MIN_TTL, MIN_TTL), MAX_TTL);
  if (ttl !== null && value !== ttl) adjusted?.(value);
  return value;
}

function mostCommon(values: readonly number[]): number {
  const counts = new Map<number, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  // Never empty: a domain is only created for hosts.
  return ([...counts].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0] as [number, number])[0];
}
