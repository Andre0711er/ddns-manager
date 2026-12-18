/** Managed domains (admins only): which zone at which provider holds the host records. */
import {
  DNS_PROVIDER_NAMES,
  type DnsProviderName,
  type ManagedDomain,
} from "../domain/entities.js";
import { createEvent, type EventData } from "../domain/events.js";
import { describeHostnameError, isWithinZone, normalizeFqdn } from "../domain/hostname.js";
import { isValidTtl, MAX_TTL, MIN_TTL, wildcardName } from "../domain/records.js";
import type { IdGenerator } from "../domain/ulid.js";
import { type Actor, audit, diffFields, eventActor, requireAdmin } from "./actor.js";
import { DuplicateError, InUseError, NotFoundError, ValidationError } from "./errors.js";
import type {
  AuditLogRepository,
  Clock,
  CnameRepository,
  DomainRepository,
  HostRepository,
  OutboxRepository,
  SyncStateRepository,
  TransactionRunner,
} from "./ports.js";

export interface DomainInput {
  readonly fqdn: string;
  readonly zone: string;
  readonly provider: string;
  readonly defaultTtl: number;
  readonly allowWildcard: boolean;
}

export type DomainUpdate = Partial<Pick<DomainInput, "provider" | "defaultTtl" | "allowWildcard">>;

export interface DomainServiceDependencies {
  readonly repositories: TransactionRunner & {
    readonly domains: DomainRepository;
    readonly hosts: HostRepository;
    readonly cnames: CnameRepository;
    readonly syncState: SyncStateRepository;
    readonly outbox: OutboxRepository;
    readonly auditLog: AuditLogRepository;
  };
  readonly clock: Clock;
  readonly newId: IdGenerator;
}

export const TTL_MESSAGE = `the TTL must be a whole number of seconds from ${MIN_TTL} to ${MAX_TTL}`;

export function checkTtl(ttl: number, field = "ttl"): number {
  if (!isValidTtl(ttl)) {
    throw new ValidationError(TTL_MESSAGE, { field });
  }
  return ttl;
}

export class DomainService {
  readonly #deps: DomainServiceDependencies;

  constructor(dependencies: DomainServiceDependencies) {
    this.#deps = dependencies;
  }

  list(actor: Actor): ManagedDomain[] {
    requireAdmin(actor);
    return this.#deps.repositories.domains.list();
  }

  /** @throws ForbiddenError, NotFoundError */
  get(actor: Actor, id: number): ManagedDomain {
    requireAdmin(actor);
    return this.#find(id);
  }

  /** @throws ForbiddenError, ValidationError */
  create(actor: Actor, input: DomainInput): ManagedDomain {
    requireAdmin(actor);
    const fqdn = this.#name(input.fqdn, "fqdn");
    const zone = this.#name(input.zone, "zone");
    if (!isWithinZone(fqdn, zone)) {
      throw new ValidationError(`${fqdn} is not part of the zone ${zone}`, { field: "zone" });
    }
    const fields = {
      fqdn,
      zone,
      provider: this.#provider(input.provider),
      defaultTtl: checkTtl(input.defaultTtl, "defaultTtl"),
      allowWildcard: input.allowWildcard,
    };
    const { domains, auditLog } = this.#deps.repositories;
    try {
      return this.#deps.repositories.transaction(() => {
        const domain = domains.create(fields);
        audit(auditLog, actor, "domain.created", "domain", domain.id, { ...fields });
        return domain;
      });
    } catch (error) {
      if (error instanceof DuplicateError) {
        throw new ValidationError(`the domain ${fqdn} exists already`, { field: "fqdn" });
      }
      throw error;
    }
  }

  /** @throws ForbiddenError, NotFoundError, ValidationError */
  update(actor: Actor, id: number, update: DomainUpdate): ManagedDomain {
    requireAdmin(actor);
    const current = this.#find(id);
    const changes = {
      ...(update.provider === undefined ? {} : { provider: this.#provider(update.provider) }),
      ...(update.defaultTtl === undefined
        ? {}
        : { defaultTtl: checkTtl(update.defaultTtl, "defaultTtl") }),
      ...(update.allowWildcard === undefined ? {} : { allowWildcard: update.allowWildcard }),
    };
    const { domains, hosts, cnames, syncState, outbox, auditLog } = this.#deps.repositories;
    return this.#deps.repositories.transaction(() => {
      const updated = domains.update(id, changes);
      const diff = diffFields(current, updated, ["provider", "defaultTtl", "allowWildcard"]);
      if (diff === null) {
        return updated;
      }
      if (updated.provider !== current.provider) {
        // The old provider keeps its records: they are no longer tracked, so
        // the sync never deletes them there. Remove them by hand if needed.
        for (const entry of [...hosts.list(), ...cnames.list()]) {
          if (entry.domainId === id) {
            syncState.untrack(current.provider, entry.fqdn);
            syncState.untrack(current.provider, wildcardName(entry.fqdn));
          }
        }
      }
      outbox.append(
        createEvent(
          "domain.updated",
          {
            fqdn: updated.fqdn,
            changes: diff as EventData<"domain.updated">["changes"],
            actor: eventActor(actor),
          },
          { now: () => this.#deps.clock.now(), newId: this.#deps.newId },
        ),
      );
      audit(auditLog, actor, "domain.updated", "domain", id, diff);
      return updated;
    });
  }

  /** @throws ForbiddenError, NotFoundError, ValidationError (still in use) */
  delete(actor: Actor, id: number): void {
    requireAdmin(actor);
    const current = this.#find(id);
    const { domains, auditLog } = this.#deps.repositories;
    try {
      this.#deps.repositories.transaction(() => {
        domains.delete(id);
        audit(auditLog, actor, "domain.deleted", "domain", id, { fqdn: current.fqdn });
      });
    } catch (error) {
      if (error instanceof InUseError) {
        throw new ValidationError("the domain still has hosts or CNAMEs; delete them first");
      }
      throw error;
    }
  }

  #find(id: number): ManagedDomain {
    const domain = this.#deps.repositories.domains.findById(id);
    if (domain === null) {
      throw new NotFoundError(`domain ${id} does not exist`);
    }
    return domain;
  }

  #name(input: string, field: string): string {
    const name = normalizeFqdn(input.trim());
    if (!name.ok) {
      throw new ValidationError(describeHostnameError(name.error), { field });
    }
    return name.value;
  }

  #provider(input: string): DnsProviderName {
    if (!(DNS_PROVIDER_NAMES as readonly string[]).includes(input)) {
      throw new ValidationError(`unknown provider "${input}"`, { field: "provider" });
    }
    return input as DnsProviderName;
  }
}
