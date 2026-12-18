import type { Clock, NewSession, SessionRepository } from "../../../application/ports.js";
import type { Session } from "../../../domain/entities.js";
import type { Database, SqlRow } from "../database.js";
import { integer, isoNow, nullableText, text } from "./rows.js";

function toSession(row: SqlRow): Session {
  return {
    idHash: text(row, "id_hash"),
    userId: integer(row, "user_id"),
    csrfToken: text(row, "csrf_token"),
    createdAt: text(row, "created_at"),
    lastSeenAt: text(row, "last_seen_at"),
    expiresAt: text(row, "expires_at"),
    ip: nullableText(row, "ip"),
    userAgent: nullableText(row, "user_agent"),
  };
}

export class SqliteSessionRepository implements SessionRepository {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  create(session: NewSession): Session {
    const now = isoNow(this.clock);
    this.db.run(
      `INSERT INTO sessions (id_hash, user_id, csrf_token, created_at, last_seen_at, expires_at, ip, user_agent)
       VALUES (:idHash, :userId, :csrfToken, :now, :now, :expiresAt, :ip, :userAgent)`,
      { ...session, now },
    );
    return this.findByIdHash(session.idHash) as Session;
  }

  findByIdHash(idHash: string): Session | null {
    const row = this.db.get("SELECT * FROM sessions WHERE id_hash = :idHash", { idHash });
    return row === undefined ? null : toSession(row);
  }

  listByUser(userId: number): Session[] {
    return this.db
      .all("SELECT * FROM sessions WHERE user_id = :userId ORDER BY last_seen_at DESC", { userId })
      .map(toSession);
  }

  touch(idHash: string): void {
    this.db.run("UPDATE sessions SET last_seen_at = :now WHERE id_hash = :idHash", {
      idHash,
      now: isoNow(this.clock),
    });
  }

  delete(idHash: string): boolean {
    return this.db.run("DELETE FROM sessions WHERE id_hash = :idHash", { idHash }).changes > 0;
  }

  deleteByUser(userId: number, exceptIdHash?: string): number {
    return this.db.run("DELETE FROM sessions WHERE user_id = :userId AND id_hash IS NOT :except", {
      userId,
      except: exceptIdHash ?? null,
    }).changes;
  }

  deleteExpired(idleCutoff: string): number {
    return this.db.run(
      "DELETE FROM sessions WHERE expires_at <= :now OR last_seen_at < :idleCutoff",
      { now: isoNow(this.clock), idleCutoff },
    ).changes;
  }
}
