import type { AuditLogRepository, Clock, NewAuditEntry } from "../../../application/ports.js";
import type { AuditEntry } from "../../../domain/entities.js";
import type { Database, SqlRow } from "../database.js";
import { integer, isoNow, nullableInteger, nullableText, text } from "./rows.js";

function toEntry(row: SqlRow): AuditEntry {
  const diff = nullableText(row, "diff");
  return {
    id: integer(row, "id"),
    userId: nullableInteger(row, "user_id"),
    username: nullableText(row, "username"),
    action: text(row, "action"),
    entity: text(row, "entity"),
    entityId: nullableText(row, "entity_id"),
    diff: diff === null ? null : (JSON.parse(diff) as Record<string, unknown>),
    at: text(row, "at"),
    ip: nullableText(row, "ip"),
  };
}

export class SqliteAuditLogRepository implements AuditLogRepository {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  append(entry: NewAuditEntry): AuditEntry {
    const { lastInsertRowid } = this.db.run(
      `INSERT INTO audit_log (user_id, username, action, entity, entity_id, diff, at, ip)
       VALUES (:userId, :username, :action, :entity, :entityId, :diff, :now, :ip)`,
      {
        userId: entry.userId,
        username: entry.username,
        action: entry.action,
        entity: entry.entity,
        entityId: entry.entityId,
        diff: entry.diff === null ? null : JSON.stringify(entry.diff),
        ip: entry.ip,
        now: isoNow(this.clock),
      },
    );
    return toEntry(
      this.db.get("SELECT * FROM audit_log WHERE id = :id", { id: lastInsertRowid }) as SqlRow,
    );
  }

  list({ limit, offset = 0 }: { readonly limit: number; readonly offset?: number }): AuditEntry[] {
    return this.db
      .all("SELECT * FROM audit_log ORDER BY at DESC, id DESC LIMIT :limit OFFSET :offset", {
        limit,
        offset,
      })
      .map(toEntry);
  }

  latest(entity: string, entityId: string, actions: readonly string[]): AuditEntry | null {
    const params: Record<string, string> = { entity, entityId };
    actions.forEach((action, i) => {
      params[`action${i}`] = action;
    });
    const placeholders = actions.map((_, i) => `:action${i}`).join(", ");
    const row = this.db.get(
      `SELECT * FROM audit_log WHERE entity = :entity AND entity_id = :entityId AND action IN (${placeholders})
       ORDER BY id DESC LIMIT 1`,
      params,
    );
    return row === undefined ? null : toEntry(row);
  }
}
