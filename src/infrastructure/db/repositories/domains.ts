import { NotFoundError } from "../../../application/errors.js";
import type {
  Clock,
  DomainChanges,
  DomainRepository,
  NewDomain,
} from "../../../application/ports.js";
import type { DnsProviderName, ManagedDomain } from "../../../domain/entities.js";
import type { Database, SqlRow } from "../database.js";
import { bool, flag, integer, isoNow, text, translateConstraints } from "./rows.js";

function toDomain(row: SqlRow): ManagedDomain {
  return {
    id: integer(row, "id"),
    fqdn: text(row, "fqdn"),
    provider: text(row, "provider") as DnsProviderName,
    zone: text(row, "zone"),
    defaultTtl: integer(row, "default_ttl"),
    allowWildcard: bool(row, "allow_wildcard"),
    createdAt: text(row, "created_at"),
    updatedAt: text(row, "updated_at"),
  };
}

export class SqliteDomainRepository implements DomainRepository {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  create(domain: NewDomain): ManagedDomain {
    const now = isoNow(this.clock);
    const { lastInsertRowid } = translateConstraints(
      { duplicate: `domain ${domain.fqdn} already exists` },
      () =>
        this.db.run(
          `INSERT INTO domains (fqdn, provider, zone, default_ttl, allow_wildcard, created_at, updated_at)
         VALUES (:fqdn, :provider, :zone, :ttl, :wildcard, :now, :now)`,
          {
            fqdn: domain.fqdn,
            provider: domain.provider,
            zone: domain.zone,
            ttl: domain.defaultTtl,
            wildcard: flag(domain.allowWildcard),
            now,
          },
        ),
    );
    return this.findById(lastInsertRowid) as ManagedDomain;
  }

  findById(id: number): ManagedDomain | null {
    const row = this.db.get("SELECT * FROM domains WHERE id = :id", { id });
    return row === undefined ? null : toDomain(row);
  }

  findByFqdn(fqdn: string): ManagedDomain | null {
    const row = this.db.get("SELECT * FROM domains WHERE fqdn = :fqdn", { fqdn });
    return row === undefined ? null : toDomain(row);
  }

  list(): ManagedDomain[] {
    return this.db.all("SELECT * FROM domains ORDER BY fqdn").map(toDomain);
  }

  update(id: number, changes: DomainChanges): ManagedDomain {
    const current = this.findById(id);
    if (current === null) {
      throw new NotFoundError(`domain ${id} does not exist`);
    }
    this.db.run(
      `UPDATE domains SET provider = :provider, default_ttl = :ttl, allow_wildcard = :wildcard,
         updated_at = :now WHERE id = :id`,
      {
        id,
        provider: changes.provider ?? current.provider,
        ttl: changes.defaultTtl ?? current.defaultTtl,
        wildcard: flag(changes.allowWildcard ?? current.allowWildcard),
        now: isoNow(this.clock),
      },
    );
    return this.findById(id) as ManagedDomain;
  }

  delete(id: number): boolean {
    const { changes } = translateConstraints(
      { inUse: "the domain still has hosts or CNAMEs" },
      () => this.db.run("DELETE FROM domains WHERE id = :id", { id }),
    );
    return changes > 0;
  }
}
