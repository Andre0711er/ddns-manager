import type { Clock, OutboxEntry, OutboxRepository } from "../../../application/ports.js";
import { type AnyDomainEvent, parseEvent } from "../../../domain/events.js";
import type { Database, SqlRow } from "../database.js";
import { integer, isoNow, nullableText, text } from "./rows.js";

/** Far-future retry time for events that can never be processed; they stay visible for inspection. */
export const PARKED_UNTIL = "9999-12-31T23:59:59.999Z";

function toEntry(row: SqlRow): OutboxEntry | { readonly corrupt: string } {
  let parsed: ReturnType<typeof parseEvent>;
  try {
    parsed = parseEvent(JSON.parse(text(row, "payload")));
  } catch (error) {
    return { corrupt: `invalid JSON (${(error as Error).message})` };
  }
  if (!parsed.ok) {
    return { corrupt: parsed.error };
  }
  return {
    seq: integer(row, "seq"),
    event: parsed.value,
    attempts: integer(row, "attempts"),
    nextAttemptAt: text(row, "next_attempt_at"),
    lastError: nullableText(row, "last_error"),
  };
}

export class SqliteOutboxRepository implements OutboxRepository {
  /**
   * @param onAppended called after every append, e.g. to wake the dispatcher.
   *   It runs inside the caller's transaction, so it must only schedule work.
   */
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
    private readonly onAppended: () => void = () => {},
  ) {}

  append(event: AnyDomainEvent): void {
    const now = isoNow(this.clock);
    this.db.run(
      `INSERT INTO outbox_events (id, type, payload, created_at, next_attempt_at)
       VALUES (:id, :type, :payload, :now, :now)`,
      { id: event.id, type: event.type, payload: JSON.stringify(event), now },
    );
    this.onAppended();
  }

  /**
   * Corrupt events (unreadable payload) are parked with the reason in
   * `last_error` instead of failing the whole batch, so one bad row cannot
   * stop delivery of all others.
   */
  findDue(limit: number): OutboxEntry[] {
    const rows = this.db.all(
      `SELECT * FROM outbox_events
       WHERE processed_at IS NULL AND next_attempt_at <= :now
       ORDER BY seq LIMIT :limit`,
      { now: isoNow(this.clock), limit },
    );
    const entries: OutboxEntry[] = [];
    for (const row of rows) {
      const entry = toEntry(row);
      if ("corrupt" in entry) {
        this.markFailed(text(row, "id"), `corrupt event, parked: ${entry.corrupt}`, PARKED_UNTIL);
      } else {
        entries.push(entry);
      }
    }
    return entries;
  }

  findEvent(eventId: string): AnyDomainEvent | null {
    const row = this.db.get("SELECT * FROM outbox_events WHERE id = :id", { id: eventId });
    if (row === undefined) {
      return null;
    }
    const entry = toEntry(row);
    return "corrupt" in entry ? null : entry.event;
  }

  markProcessed(eventId: string): void {
    this.db.run("UPDATE outbox_events SET processed_at = :now, last_error = NULL WHERE id = :id", {
      id: eventId,
      now: isoNow(this.clock),
    });
  }

  markFailed(eventId: string, error: string, nextAttemptAt: string): void {
    this.db.run(
      `UPDATE outbox_events SET attempts = attempts + 1, last_error = :error, next_attempt_at = :next
       WHERE id = :id`,
      { id: eventId, error, next: nextAttemptAt },
    );
  }

  markGivenUp(eventId: string, error: string): void {
    this.db.run(
      `UPDATE outbox_events SET attempts = attempts + 1, processed_at = :now, last_error = :error
       WHERE id = :id`,
      { id: eventId, error, now: isoNow(this.clock) },
    );
  }

  deleteProcessedBefore(cutoff: string): number {
    return this.db.run(
      "DELETE FROM outbox_events WHERE processed_at IS NOT NULL AND processed_at < :cutoff",
      {
        cutoff,
      },
    ).changes;
  }
}
