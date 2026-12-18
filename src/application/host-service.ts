/**
 * Hosts and CNAMEs: what the web UI may see and change. Administrators manage
 * everything; users see their own hosts and may change a few harmless fields
 * and their update secret. Every change writes an outbox event (which drives
 * the DNS sync and webhooks) and an audit entry in the same transaction.
 */
import type {
  Cname,
  Host,
  ManagedDomain,
  SyncState,
  UpdateLogEntry,
  UpdateLogResult,
} from "../domain/entities.js";
import { createEvent, type EventData } from "../domain/events.js";
import { describeHostnameError, normalizeFqdn, normalizeLabel } from "../domain/hostname.js";
import { wildcardName } from "../domain/records.js";
import type { IdGenerator } from "../domain/ulid.js";
import { type Actor, audit, diffFields, eventActor, isAdmin, requireAdmin } from "./actor.js";
import { checkTtl } from "./domain-service.js";
import {
  DuplicateError,
  ForbiddenError,
  MissingReferenceError,
  NotFoundError,
  ValidationError,
} from "./errors.js";
import { PasswordConfirmation } from "./password-confirmation.js";
import type {
  AuditLogRepository,
  Clock,
  CnameRepository,
  DomainRepository,
  HostChanges,
  HostRepository,
  OutboxRepository,
  PasswordHasher,
  SecretBox,
  SyncStateRepository,
  TransactionRunner,
  UpdateLogRepository,
  UserRepository,
} from "./ports.js";

export const UPDATE_USERNAME_PATTERN = /^[A-Za-z0-9._@-]{1,64}$/;
export const MAX_DESCRIPTION_LENGTH = 500;
export const SECRET_LENGTH = 32;
/** Binds the stored copy of an update secret to its purpose (SecretBox AAD). */
export const UPDATE_SECRET_CONTEXT = "update-secret";

/** Whether the update secret of a host can be shown again. */
export type SecretCopyStatus = "available" | "no-app-secret" | "not-stored";

export const SECRET_COPY_MESSAGES = {
  "no-app-secret":
    "The update secret cannot be shown again: DDNS_APP_SECRET is not set, so no copy is stored.",
  "not-stored":
    "No copy of this update secret is stored (it is older than this feature). Create a new update secret; its copy is kept from then on.",
  unreadable:
    "The stored copy of the update secret cannot be decrypted, probably because DDNS_APP_SECRET changed. Create a new update secret.",
} as const;

export interface HostInput {
  readonly domainId: number;
  readonly hostname: string;
  /** Defaults to the domain's default TTL. */
  readonly ttl?: number;
  /** Defaults to the host name. */
  readonly updateUsername?: string;
  readonly ipv4Enabled?: boolean;
  readonly ipv6Enabled?: boolean;
  readonly allowPrivateIps?: boolean;
  readonly ownerUserId?: number | null;
  readonly description?: string;
  readonly enabled?: boolean;
}

export type HostUpdate = Omit<HostChanges, "updateSecretHash" | "updateSecretEnc">;

/** Fields a user (not an admin) may change on their own hosts. */
const USER_EDITABLE: readonly (keyof HostUpdate)[] = [
  "ttl",
  "ipv4Enabled",
  "ipv6Enabled",
  "description",
  "enabled",
];
const AUDITED: readonly (keyof Host)[] = [
  "ttl",
  "updateUsername",
  "ipv4Enabled",
  "ipv6Enabled",
  "allowPrivateIps",
  "ownerUserId",
  "description",
  "enabled",
];

export interface CnameInput {
  readonly domainId: number;
  readonly hostname: string;
  readonly targetHostId: number;
  /** Defaults to the domain's default TTL. */
  readonly ttl?: number;
}

export interface HostServiceDependencies {
  readonly repositories: TransactionRunner & {
    readonly domains: DomainRepository;
    readonly hosts: HostRepository;
    readonly cnames: CnameRepository;
    readonly users: UserRepository;
    readonly updateLog: UpdateLogRepository;
    readonly syncState: SyncStateRepository;
    readonly outbox: OutboxRepository;
    readonly auditLog: AuditLogRepository;
  };
  readonly passwordHasher: PasswordHasher;
  /** Generates update secrets (≥ 128 bits). */
  readonly newSecret: () => string;
  readonly clock: Clock;
  readonly newId: IdGenerator;
  /**
   * Encrypts a copy of each new update secret, so its owner can show the
   * client configuration again. `null` (the default) without DDNS_APP_SECRET.
   */
  readonly secretBox?: SecretBox | null;
  /** Confirms the password before a stored secret is shown; one is created if missing. */
  readonly passwordConfirmation?: PasswordConfirmation;
}

export interface UpdateLogFilter {
  readonly hostId?: number;
  readonly result?: UpdateLogResult;
  readonly beforeId?: number;
  readonly limit: number;
}

export class HostService {
  readonly #deps: HostServiceDependencies;
  readonly #box: SecretBox | null;
  readonly #confirmation: PasswordConfirmation;

  constructor(dependencies: HostServiceDependencies) {
    this.#deps = dependencies;
    this.#box = dependencies.secretBox ?? null;
    this.#confirmation =
      dependencies.passwordConfirmation ??
      new PasswordConfirmation({
        passwordHasher: dependencies.passwordHasher,
        clock: dependencies.clock,
      });
  }

  /** The hosts the actor may see, optionally filtered by a search term (name, description). */
  list(actor: Actor, search = ""): Host[] {
    const term = search.trim().toLowerCase();
    return this.#visibleHosts(actor).filter(
      (host) =>
        term === "" ||
        host.fqdn.includes(term) ||
        host.description.toLowerCase().includes(term) ||
        host.updateUsername.toLowerCase().includes(term),
    );
  }

  /** @throws NotFoundError (also for hosts the actor may not see) */
  get(actor: Actor, id: number): Host {
    const host = this.#deps.repositories.hosts.findById(id);
    if (host === null || !this.#canSee(actor, host)) {
      throw new NotFoundError(`host ${id} does not exist`);
    }
    return host;
  }

  /** DNS sync state of the host's record sets (including the wildcard). */
  syncStatus(actor: Actor, id: number): SyncState[] {
    const host = this.get(actor, id);
    const { syncState } = this.#deps.repositories;
    return [host.fqdn, wildcardName(host.fqdn)].flatMap((name) => syncState.listByName(name));
  }

  /** Record sets that could not be synced, limited to the actor's hosts. */
  failedSyncs(actor: Actor): SyncState[] {
    const failed = this.#deps.repositories.syncState.listByStatus("failed");
    if (isAdmin(actor)) {
      return failed;
    }
    const names = new Set(
      this.#visibleHosts(actor).flatMap((host) => [host.fqdn, wildcardName(host.fqdn)]),
    );
    return failed.filter((state) => names.has(state.recordName));
  }

  updateLog(actor: Actor, filter: UpdateLogFilter): UpdateLogEntry[] {
    const { updateLog } = this.#deps.repositories;
    if (filter.hostId !== undefined) {
      this.get(actor, filter.hostId);
    }
    const query = {
      limit: filter.limit,
      ...(filter.hostId === undefined ? {} : { hostId: filter.hostId }),
      ...(filter.result === undefined ? {} : { result: filter.result }),
      ...(filter.beforeId === undefined ? {} : { beforeId: filter.beforeId }),
    };
    return isAdmin(actor)
      ? updateLog.listRecent(query)
      : updateLog.listRecent({ ...query, hostIds: this.#visibleHosts(actor).map((h) => h.id) });
  }

  /**
   * Creates a host with a generated update secret, which is returned only here.
   * @throws ForbiddenError, ValidationError
   */
  async create(
    actor: Actor,
    input: HostInput,
  ): Promise<{ readonly host: Host; readonly secret: string }> {
    requireAdmin(actor);
    const domain = this.#domain(input.domainId);
    const hostname = this.#label(input.hostname, domain);
    this.#ensureNameFree(hostname, domain);
    const updateUsername = this.#updateUsername(input.updateUsername ?? hostname, null);
    const fields = {
      domainId: domain.id,
      hostname,
      ttl: checkTtl(input.ttl ?? domain.defaultTtl),
      updateUsername,
      ipv4Enabled: input.ipv4Enabled ?? true,
      ipv6Enabled: input.ipv6Enabled ?? true,
      allowPrivateIps: input.allowPrivateIps ?? false,
      ownerUserId: this.#owner(input.ownerUserId ?? null),
      description: this.#description(input.description ?? ""),
      enabled: input.enabled ?? true,
    };
    const secret = this.#deps.newSecret();
    const updateSecretHash = await this.#deps.passwordHasher.hash(secret);
    const updateSecretEnc = this.#seal(secret);
    const { hosts, outbox, auditLog } = this.#deps.repositories;
    const host = this.#translate(() =>
      this.#deps.repositories.transaction(() => {
        const created = hosts.create({ ...fields, updateSecretHash, updateSecretEnc });
        outbox.append(
          this.#event("host.created", {
            fqdn: created.fqdn,
            ttl: created.ttl,
            ipv4: created.ipv4?.text ?? null,
            ipv6: created.ipv6?.text ?? null,
            actor: eventActor(actor),
          }),
        );
        audit(auditLog, actor, "host.created", "host", created.id, {
          fqdn: created.fqdn,
          updateUsername: created.updateUsername,
          ownerUserId: created.ownerUserId,
        });
        return created;
      }),
    );
    return { host, secret };
  }

  /**
   * Changes settings of a host. Users may only change TTL, address families,
   * description and the enabled state of their own hosts.
   * @throws ForbiddenError, NotFoundError, ValidationError
   */
  update(actor: Actor, id: number, update: HostUpdate): Host {
    const current = this.get(actor, id);
    if (!isAdmin(actor)) {
      const forbidden = (Object.keys(update) as (keyof HostUpdate)[]).filter(
        (field) => update[field] !== undefined && !USER_EDITABLE.includes(field),
      );
      if (forbidden.length > 0) {
        throw new ForbiddenError(`only administrators can change ${forbidden.join(", ")}`);
      }
    }
    const changes: HostChanges = {
      ...update,
      ...(update.ttl === undefined ? {} : { ttl: checkTtl(update.ttl) }),
      ...(update.updateUsername === undefined
        ? {}
        : { updateUsername: this.#updateUsername(update.updateUsername, current.id) }),
      ...(update.ownerUserId === undefined ? {} : { ownerUserId: this.#owner(update.ownerUserId) }),
      ...(update.description === undefined
        ? {}
        : { description: this.#description(update.description) }),
    };
    const { hosts, outbox, auditLog } = this.#deps.repositories;
    return this.#translate(() =>
      this.#deps.repositories.transaction(() => {
        const updated = hosts.update(id, changes);
        const diff = diffFields(current, updated, AUDITED);
        if (diff !== null) {
          outbox.append(
            this.#event("host.updated", {
              fqdn: updated.fqdn,
              changes: diff as EventData<"host.updated">["changes"],
              actor: eventActor(actor),
            }),
          );
          audit(auditLog, actor, "host.updated", "host", id, diff);
        }
        return updated;
      }),
    );
  }

  /** Replaces the update secret and returns the new one (shown once). @throws NotFoundError */
  async regenerateSecret(actor: Actor, id: number): Promise<string> {
    this.get(actor, id);
    const secret = this.#deps.newSecret();
    const updateSecretHash = await this.#deps.passwordHasher.hash(secret);
    const updateSecretEnc = this.#seal(secret);
    const { hosts, auditLog } = this.#deps.repositories;
    this.#deps.repositories.transaction(() => {
      hosts.update(id, { updateSecretHash, updateSecretEnc });
      audit(auditLog, actor, "host.secret_regenerated", "host", id);
    });
    return secret;
  }

  /** Whether the host's update secret can be shown again (see `revealSecret`). */
  secretCopyStatus(host: Host): SecretCopyStatus {
    if (this.#box === null) return "no-app-secret";
    return host.updateSecretEnc === null ? "not-stored" : "available";
  }

  /**
   * Returns the stored update secret after the signed-in user confirmed their
   * own password, for showing the client configuration again. Audited.
   * @throws ForbiddenError, NotFoundError, ValidationError
   */
  async revealSecret(actor: Actor, id: number, password: string): Promise<string> {
    if (actor.kind !== "user") {
      throw new ForbiddenError("only a signed-in user can show an update secret");
    }
    const host = this.get(actor, id);
    const status = this.secretCopyStatus(host);
    if (status !== "available") {
      throw new ValidationError(SECRET_COPY_MESSAGES[status]);
    }
    const user = this.#deps.repositories.users.findById(actor.userId);
    if (user === null) {
      throw new ForbiddenError();
    }
    await this.#confirmation.confirm(user, password);
    let secret: string;
    try {
      secret = (this.#box as SecretBox).open(host.updateSecretEnc as string, UPDATE_SECRET_CONTEXT);
    } catch {
      throw new ValidationError(SECRET_COPY_MESSAGES.unreadable);
    }
    audit(this.#deps.repositories.auditLog, actor, "host.secret_shown", "host", id);
    return secret;
  }

  #seal(secret: string): string | null {
    return this.#box === null ? null : this.#box.seal(secret, UPDATE_SECRET_CONTEXT);
  }

  /** Deletes the host and its CNAMEs, and removes their DNS records. @throws ForbiddenError, NotFoundError */
  delete(actor: Actor, id: number): void {
    requireAdmin(actor);
    const host = this.get(actor, id);
    const { hosts, cnames, outbox, auditLog } = this.#deps.repositories;
    this.#deps.repositories.transaction(() => {
      // The CNAMEs go with the host (foreign key); their records must go too.
      for (const cname of cnames.listByTarget(id)) {
        outbox.append(
          this.#event("cname.deleted", {
            fqdn: cname.fqdn,
            target: host.fqdn,
            actor: eventActor(actor),
          }),
        );
      }
      hosts.delete(id);
      outbox.append(this.#event("host.deleted", { fqdn: host.fqdn, actor: eventActor(actor) }));
      audit(auditLog, actor, "host.deleted", "host", id, { fqdn: host.fqdn });
    });
  }

  /** CNAMEs the actor may see: all for admins, those pointing at their hosts for users. */
  listCnames(actor: Actor): Cname[] {
    const all = this.#deps.repositories.cnames.list();
    if (isAdmin(actor)) {
      return all;
    }
    const own = new Set(this.#visibleHosts(actor).map((host) => host.id));
    return all.filter((cname) => own.has(cname.targetHostId));
  }

  /** @throws ForbiddenError, ValidationError */
  createCname(actor: Actor, input: CnameInput): Cname {
    requireAdmin(actor);
    const domain = this.#domain(input.domainId);
    const hostname = this.#label(input.hostname, domain);
    this.#ensureNameFree(hostname, domain);
    const target = this.#deps.repositories.hosts.findById(input.targetHostId);
    if (target === null) {
      throw new ValidationError("choose the host the CNAME points to", { field: "targetHostId" });
    }
    const ttl = checkTtl(input.ttl ?? domain.defaultTtl);
    const { cnames, outbox, auditLog } = this.#deps.repositories;
    return this.#translate(() =>
      this.#deps.repositories.transaction(() => {
        const cname = cnames.create({
          domainId: domain.id,
          hostname,
          targetHostId: target.id,
          ttl,
        });
        outbox.append(
          this.#event("cname.created", {
            fqdn: cname.fqdn,
            target: target.fqdn,
            ttl,
            actor: eventActor(actor),
          }),
        );
        audit(auditLog, actor, "cname.created", "cname", cname.id, {
          fqdn: cname.fqdn,
          target: target.fqdn,
        });
        return cname;
      }),
    );
  }

  /** @throws ForbiddenError, NotFoundError */
  deleteCname(actor: Actor, id: number): void {
    requireAdmin(actor);
    const { cnames, hosts, outbox, auditLog } = this.#deps.repositories;
    const cname = cnames.findById(id);
    if (cname === null) {
      throw new NotFoundError(`CNAME ${id} does not exist`);
    }
    const target = hosts.findById(cname.targetHostId) as Host;
    this.#deps.repositories.transaction(() => {
      cnames.delete(id);
      outbox.append(
        this.#event("cname.deleted", {
          fqdn: cname.fqdn,
          target: target.fqdn,
          actor: eventActor(actor),
        }),
      );
      audit(auditLog, actor, "cname.deleted", "cname", id, { fqdn: cname.fqdn });
    });
  }

  #visibleHosts(actor: Actor): Host[] {
    const all = this.#deps.repositories.hosts.list();
    return isAdmin(actor) ? all : all.filter((host) => this.#canSee(actor, host));
  }

  #canSee(actor: Actor, host: Host): boolean {
    return isAdmin(actor) || (actor.kind === "user" && host.ownerUserId === actor.userId);
  }

  #domain(id: number): ManagedDomain {
    const domain = this.#deps.repositories.domains.findById(id);
    if (domain === null) {
      throw new ValidationError("choose a domain", { field: "domainId" });
    }
    return domain;
  }

  #label(input: string, domain: ManagedDomain): string {
    const label = normalizeLabel(input.trim());
    if (!label.ok) {
      throw new ValidationError(describeHostnameError(label.error), { field: "hostname" });
    }
    const fqdn = normalizeFqdn(`${label.value}.${domain.fqdn}`);
    if (!fqdn.ok) {
      throw new ValidationError(describeHostnameError(fqdn.error), { field: "hostname" });
    }
    return label.value;
  }

  #ensureNameFree(hostname: string, domain: ManagedDomain): void {
    const fqdn = `${hostname}.${domain.fqdn}`;
    const { hosts, cnames } = this.#deps.repositories;
    if (hosts.findByFqdn(fqdn) !== null || cnames.findByFqdn(fqdn) !== null) {
      throw new ValidationError(`${fqdn} exists already`, { field: "hostname" });
    }
  }

  #updateUsername(input: string, hostId: number | null): string {
    const username = input.trim();
    if (!UPDATE_USERNAME_PATTERN.test(username)) {
      throw new ValidationError(
        "the update username must have 1 to 64 characters: letters, digits, dot, underscore, @ or hyphen",
        { field: "updateUsername" },
      );
    }
    const owner = this.#deps.repositories.hosts.findByUpdateUsername(username);
    if (owner !== null && owner.id !== hostId) {
      throw new ValidationError("another host uses this update username", {
        field: "updateUsername",
      });
    }
    return username;
  }

  #owner(userId: number | null): number | null {
    if (userId !== null && this.#deps.repositories.users.findById(userId) === null) {
      throw new ValidationError("the owner does not exist", { field: "ownerUserId" });
    }
    return userId;
  }

  #description(input: string): string {
    const description = input.trim();
    if (description.length > MAX_DESCRIPTION_LENGTH) {
      throw new ValidationError(
        `the description must not be longer than ${MAX_DESCRIPTION_LENGTH} characters`,
        { field: "description" },
      );
    }
    return description;
  }

  /** Turns constraint errors that slipped past the checks (races) into validation errors. */
  #translate<T>(fn: () => T): T {
    try {
      return fn();
    } catch (error) {
      if (error instanceof DuplicateError || error instanceof MissingReferenceError) {
        throw new ValidationError(error.message, { cause: error });
      }
      throw error;
    }
  }

  #event<T extends Parameters<typeof createEvent>[0]>(type: T, data: EventData<T>) {
    return createEvent(type, data, { now: () => this.#deps.clock.now(), newId: this.#deps.newId });
  }
}
