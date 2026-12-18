import type { Clock, NewUpdateLogEntry, UpdateLogRepository } from "../../../application/ports.js";
import type { UpdateLogEntry, UpdateLogResult } from "../../../domain/entities.js";
import type { Database, SqlRow } from "../database.js";
import {
  integer,
  isoNow,
  nullableInteger,
  nullableText,
  text,
  translateConstraints,
} from "./rows.js";

function toEntry(row: SqlRow): UpdateLogEntry {
  return {
    id: integer(row, "id"),
    hostId: nullableInteger(row, "host_id"),
    at: text(row, "at"),
    result: text(row, "result") as UpdateLogResult,
    message: text(row, "message"),
    sentIpv4: nullableText(row, "sent_ipv4"),
    sentIpv6: nullableText(row, "sent_ipv6"),
    callerIp: nullableText(row, "caller_ip"),
    userAgent: nullableText(row, "user_agent"),
  };
}

export class SqliteUpdateLogRepository implements UpdateLogRepository {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  /** @throws MissingReferenceError if the host does not exist (any more). */
  append(entry: NewUpdateLogEntry): UpdateLogEntry {
    const { lastInsertRowid } = translateConstraints(
      { missingReference: `host ${entry.hostId} does not exist` },
      () =>
        this.db.run(
          `INSERT INTO update_log (host_id, at, result, message, sent_ipv4, sent_ipv6, caller_ip, user_agent)
         VALUES (:hostId, :at, :result, :message, :sentIpv4, :sentIpv6, :callerIp, :userAgent)`,
          { ...entry, at: isoNow(this.clock) },
        ),
    );
    return toEntry(
      this.db.get("SELECT * FROM update_log WHERE id = :id", { id: lastInsertRowid }) as SqlRow,
    );
  }

  listRecent({
    hostId,
    limit,
  }: {
    readonly hostId?: number;
    readonly limit: number;
  }): UpdateLogEntry[] {
    const rows =
      hostId === undefined
        ? this.db.all("SELECT * FROM update_log ORDER BY at DESC, id DESC LIMIT :limit", { limit })
        : this.db.all(
            "SELECT * FROM update_log WHERE host_id = :hostId ORDER BY at DESC, id DESC LIMIT :limit",
            {
              hostId,
              limit,
            },
          );
    return rows.map(toEntry);
  }

  deleteBefore(cutoff: string): number {
    return this.db.run("DELETE FROM update_log WHERE at < :cutoff", { cutoff }).changes;
  }
}
