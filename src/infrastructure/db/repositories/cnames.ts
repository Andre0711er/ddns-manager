import type { Clock, CnameRepository, NewCname } from "../../../application/ports.js";
import type { Cname } from "../../../domain/entities.js";
import type { Database, SqlRow } from "../database.js";
import { integer, isoNow, text, translateConstraints } from "./rows.js";

const SELECT = `SELECT c.*, d.fqdn AS domain_fqdn FROM cnames c JOIN domains d ON d.id = c.domain_id`;

function toCname(row: SqlRow): Cname {
  return {
    id: integer(row, "id"),
    domainId: integer(row, "domain_id"),
    hostname: text(row, "hostname"),
    fqdn: `${text(row, "hostname")}.${text(row, "domain_fqdn")}`,
    targetHostId: integer(row, "target_host_id"),
    ttl: integer(row, "ttl"),
    createdAt: text(row, "created_at"),
    updatedAt: text(row, "updated_at"),
  };
}

export class SqliteCnameRepository implements CnameRepository {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  create(cname: NewCname): Cname {
    const now = isoNow(this.clock);
    const { lastInsertRowid } = translateConstraints(
      {
        duplicate: "the name is already taken",
        missingReference: "the domain or target host does not exist",
      },
      () =>
        this.db.run(
          `INSERT INTO cnames (domain_id, hostname, target_host_id, ttl, created_at, updated_at)
           VALUES (:domainId, :hostname, :targetHostId, :ttl, :now, :now)`,
          {
            domainId: cname.domainId,
            hostname: cname.hostname,
            targetHostId: cname.targetHostId,
            ttl: cname.ttl,
            now,
          },
        ),
    );
    return this.findById(lastInsertRowid) as Cname;
  }

  findById(id: number): Cname | null {
    const row = this.db.get(`${SELECT} WHERE c.id = :id`, { id });
    return row === undefined ? null : toCname(row);
  }

  findByFqdn(fqdn: string): Cname | null {
    const row = this.db.get(`${SELECT} WHERE c.hostname || '.' || d.fqdn = :fqdn`, { fqdn });
    return row === undefined ? null : toCname(row);
  }

  list(): Cname[] {
    return this.db.all(`${SELECT} ORDER BY d.fqdn, c.hostname`).map(toCname);
  }

  listByTarget(hostId: number): Cname[] {
    return this.db
      .all(`${SELECT} WHERE c.target_host_id = :hostId ORDER BY c.hostname`, { hostId })
      .map(toCname);
  }

  delete(id: number): boolean {
    return this.db.run("DELETE FROM cnames WHERE id = :id", { id }).changes > 0;
  }
}
