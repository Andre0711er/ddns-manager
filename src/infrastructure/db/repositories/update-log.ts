import type {
  Clock,
  NewUpdateLogEntry,
  UpdateLogQuery,
  UpdateLogRepository,
} from "../../../application/ports.js";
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
  append(entry: NewUpdateLogEntry, at?: string): UpdateLogEntry {
    const { lastInsertRowid } = translateConstraints(
      { missingReference: `host ${entry.hostId} does not exist` },
      () =>
        this.db.run(
          `INSERT INTO update_log (host_id, at, result, message, sent_ipv4, sent_ipv6, caller_ip, user_agent)
         VALUES (:hostId, :at, :result, :message, :sentIpv4, :sentIpv6, :callerIp, :userAgent)`,
          { ...entry, at: at ?? isoNow(this.clock) },
        ),
    );
    return toEntry(
      this.db.get("SELECT * FROM update_log WHERE id = :id", { id: lastInsertRowid }) as SqlRow,
    );
  }

  listRecent({ hostId, hostIds, result, beforeId, limit }: UpdateLogQuery): UpdateLogEntry[] {
    if (hostIds !== undefined && hostIds.length === 0) {
      return [];
    }
    const conditions: string[] = [];
    const params: Record<string, string | number> = { limit };
    if (hostId !== undefined) {
      conditions.push("host_id = :hostId");
      params["hostId"] = hostId;
    }
    if (hostIds !== undefined) {
      // Integers only, so they can be inlined safely.
      conditions.push(`host_id IN (${hostIds.map((id) => Math.trunc(id)).join(", ")})`);
    }
    if (result !== undefined) {
      conditions.push("result = :result");
      params["result"] = result;
    }
    if (beforeId !== undefined) {
      // Entries after `beforeId` in the order below (imported entries can be older than
      // their id says); an id that no longer exists falls back to plain id order.
      conditions.push(
        `CASE WHEN EXISTS (SELECT 1 FROM update_log WHERE id = :beforeId)
           THEN (at, id) < (SELECT at, id FROM update_log WHERE id = :beforeId)
           ELSE id < :beforeId END`,
      );
      params["beforeId"] = beforeId;
    }
    const where = conditions.length === 0 ? "" : `WHERE ${conditions.join(" AND ")}`;
    return this.db
      .all(`SELECT * FROM update_log ${where} ORDER BY at DESC, id DESC LIMIT :limit`, params)
      .map(toEntry);
  }

  deleteBefore(cutoff: string): number {
    return this.db.run("DELETE FROM update_log WHERE at < :cutoff", { cutoff }).changes;
  }
}
