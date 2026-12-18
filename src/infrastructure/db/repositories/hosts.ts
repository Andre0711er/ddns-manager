import { NotFoundError } from "../../../application/errors.js";
import type {
  AddressChanges,
  Clock,
  HostChanges,
  HostRepository,
  NewHost,
} from "../../../application/ports.js";
import type { Host } from "../../../domain/entities.js";
import type { Database, SqlParams, SqlRow } from "../database.js";
import {
  bool,
  flag,
  integer,
  isoNow,
  nullableInteger,
  nullableText,
  storedIp,
  text,
  translateConstraints,
} from "./rows.js";

const SELECT = `SELECT h.*, d.fqdn AS domain_fqdn FROM hosts h JOIN domains d ON d.id = h.domain_id`;

function toHost(row: SqlRow): Host {
  return {
    id: integer(row, "id"),
    domainId: integer(row, "domain_id"),
    hostname: text(row, "hostname"),
    fqdn: `${text(row, "hostname")}.${text(row, "domain_fqdn")}`,
    ipv4: storedIp(row, "ipv4"),
    ipv4UpdatedAt: nullableText(row, "ipv4_updated_at"),
    ipv6: storedIp(row, "ipv6"),
    ipv6UpdatedAt: nullableText(row, "ipv6_updated_at"),
    ipv4Enabled: bool(row, "ipv4_enabled"),
    ipv6Enabled: bool(row, "ipv6_enabled"),
    allowPrivateIps: bool(row, "allow_private_ips"),
    ttl: integer(row, "ttl"),
    updateUsername: text(row, "update_username"),
    updateSecretHash: text(row, "update_secret_hash"),
    updateSecretEnc: nullableText(row, "update_secret_enc"),
    ownerUserId: nullableInteger(row, "owner_user_id"),
    description: text(row, "description"),
    enabled: bool(row, "enabled"),
    createdAt: text(row, "created_at"),
    updatedAt: text(row, "updated_at"),
  };
}

/** Column and SQL value for each changeable field. */
const CHANGE_COLUMNS: {
  readonly [K in keyof Required<HostChanges>]: (
    value: Required<HostChanges>[K],
  ) => [string, SqlParams[string]];
} = {
  ttl: (value) => ["ttl", value],
  updateUsername: (value) => ["update_username", value],
  updateSecretHash: (value) => ["update_secret_hash", value],
  updateSecretEnc: (value) => ["update_secret_enc", value],
  ipv4Enabled: (value) => ["ipv4_enabled", flag(value)],
  ipv6Enabled: (value) => ["ipv6_enabled", flag(value)],
  allowPrivateIps: (value) => ["allow_private_ips", flag(value)],
  ownerUserId: (value) => ["owner_user_id", value],
  description: (value) => ["description", value],
  enabled: (value) => ["enabled", flag(value)],
};

const CONSTRAINT_MESSAGES = {
  duplicate: "the host name or update username is already taken",
  missingReference: "the domain or owner does not exist",
};

export class SqliteHostRepository implements HostRepository {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  create(host: NewHost): Host {
    const now = isoNow(this.clock);
    const ipv4 = host.ipv4 ?? null;
    const ipv6 = host.ipv6 ?? null;
    const { lastInsertRowid } = translateConstraints(CONSTRAINT_MESSAGES, () =>
      this.db.run(
        `INSERT INTO hosts (domain_id, hostname, ipv4, ipv4_updated_at, ipv6, ipv6_updated_at,
           ipv4_enabled, ipv6_enabled, allow_private_ips, ttl, update_username, update_secret_hash,
           update_secret_enc, owner_user_id, description, enabled, created_at, updated_at)
         VALUES (:domainId, :hostname, :ipv4, :ipv4At, :ipv6, :ipv6At, :ipv4Enabled, :ipv6Enabled,
           :allowPrivateIps, :ttl, :updateUsername, :updateSecretHash, :updateSecretEnc, :ownerUserId, :description,
           :enabled, :now, :now)`,
        {
          domainId: host.domainId,
          hostname: host.hostname,
          ipv4: ipv4?.text ?? null,
          ipv4At: ipv4 === null ? null : (host.addressesUpdatedAt ?? now),
          ipv6: ipv6?.text ?? null,
          ipv6At: ipv6 === null ? null : (host.addressesUpdatedAt ?? now),
          ipv4Enabled: flag(host.ipv4Enabled ?? true),
          ipv6Enabled: flag(host.ipv6Enabled ?? true),
          allowPrivateIps: flag(host.allowPrivateIps ?? false),
          ttl: host.ttl,
          updateUsername: host.updateUsername,
          updateSecretHash: host.updateSecretHash,
          updateSecretEnc: host.updateSecretEnc ?? null,
          ownerUserId: host.ownerUserId ?? null,
          description: host.description ?? "",
          enabled: flag(host.enabled ?? true),
          now,
        },
      ),
    );
    return this.#require(lastInsertRowid);
  }

  findById(id: number): Host | null {
    const row = this.db.get(`${SELECT} WHERE h.id = :id`, { id });
    return row === undefined ? null : toHost(row);
  }

  findByFqdn(fqdn: string): Host | null {
    const row = this.db.get(`${SELECT} WHERE h.hostname || '.' || d.fqdn = :fqdn`, { fqdn });
    return row === undefined ? null : toHost(row);
  }

  findByUpdateUsername(username: string): Host | null {
    const row = this.db.get(`${SELECT} WHERE h.update_username = :username`, { username });
    return row === undefined ? null : toHost(row);
  }

  list(): Host[] {
    return this.db.all(`${SELECT} ORDER BY d.fqdn, h.hostname`).map(toHost);
  }

  update(id: number, changes: HostChanges): Host {
    const assignments: string[] = [];
    const params: Record<string, SqlParams[string]> = { id, now: isoNow(this.clock) };
    for (const [field, value] of Object.entries(changes)) {
      if (value === undefined) continue;
      const toColumn = CHANGE_COLUMNS[field as keyof HostChanges] as (
        v: unknown,
      ) => [string, SqlParams[string]];
      const [column, sqlValue] = toColumn(value);
      assignments.push(`${column} = :${column}`);
      params[column] = sqlValue;
    }
    if (assignments.length > 0) {
      const { changes: updated } = translateConstraints(CONSTRAINT_MESSAGES, () =>
        this.db.run(
          `UPDATE hosts SET ${assignments.join(", ")}, updated_at = :now WHERE id = :id`,
          params,
        ),
      );
      if (updated === 0) throw new NotFoundError(`host ${id} does not exist`);
    }
    return this.#require(id);
  }

  setAddresses(id: number, changes: AddressChanges, at?: string): Host {
    const now = isoNow(this.clock);
    const assignments: string[] = [];
    const params: Record<string, SqlParams[string]> = { id, now, at: at ?? now };
    for (const family of ["ipv4", "ipv6"] as const) {
      const value = changes[family];
      if (value === undefined) continue;
      assignments.push(`${family} = :${family}`, `${family}_updated_at = :at`);
      params[family] = value?.text ?? null;
    }
    if (assignments.length > 0) {
      this.db.run(
        `UPDATE hosts SET ${assignments.join(", ")}, updated_at = :now WHERE id = :id`,
        params,
      );
    }
    return this.#require(id);
  }

  delete(id: number): boolean {
    return this.db.run("DELETE FROM hosts WHERE id = :id", { id }).changes > 0;
  }

  #require(id: number): Host {
    const host = this.findById(id);
    if (host === null) throw new NotFoundError(`host ${id} does not exist`);
    return host;
  }
}
