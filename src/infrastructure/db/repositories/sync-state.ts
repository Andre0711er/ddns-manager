import type { Clock, RecordKey, SyncStateRepository } from "../../../application/ports.js";
import type { DnsProviderName, SyncState, SyncStatus } from "../../../domain/entities.js";
import type { RecordType } from "../../../domain/records.js";
import type { Database, SqlRow } from "../database.js";
import { isoNow, nullableText, text } from "./rows.js";

function toState(row: SqlRow): SyncState {
  return {
    provider: text(row, "provider") as DnsProviderName,
    recordName: text(row, "record_name"),
    recordType: text(row, "record_type") as RecordType,
    zone: nullableText(row, "zone"),
    desiredValue: nullableText(row, "desired_value"),
    syncedValue: nullableText(row, "synced_value"),
    status: text(row, "status") as SyncStatus,
    lastError: nullableText(row, "last_error"),
    syncedAt: nullableText(row, "synced_at"),
    updatedAt: text(row, "updated_at"),
  };
}

const keyParams = (key: RecordKey) => ({
  provider: key.provider,
  name: key.recordName,
  type: key.recordType,
});

const ORDER = "ORDER BY record_name, record_type, provider";

export class SqliteSyncStateRepository implements SyncStateRepository {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  setDesired(key: RecordKey, zone: string, desiredValue: string | null): void {
    this.db.run(
      `INSERT INTO sync_state (provider, record_name, record_type, zone, desired_value, status, updated_at)
       VALUES (:provider, :name, :type, :zone, :value, CASE WHEN :value IS NULL THEN 'synced' ELSE 'pending' END, :now)
       ON CONFLICT (provider, record_name, record_type) DO UPDATE SET
         zone = excluded.zone,
         desired_value = excluded.desired_value,
         status = CASE WHEN excluded.desired_value IS sync_state.synced_value THEN 'synced' ELSE 'pending' END,
         last_error = NULL,
         updated_at = excluded.updated_at
       WHERE excluded.desired_value IS NOT sync_state.desired_value
          OR excluded.zone IS NOT sync_state.zone`,
      { ...keyParams(key), zone, value: desiredValue, now: isoNow(this.clock) },
    );
  }

  markSynced(key: RecordKey, syncedValue: string | null): void {
    const now = isoNow(this.clock);
    this.db.run(
      `INSERT INTO sync_state (provider, record_name, record_type, desired_value, synced_value, status, synced_at, updated_at)
       VALUES (:provider, :name, :type, :value, :value, 'synced', :now, :now)
       ON CONFLICT (provider, record_name, record_type) DO UPDATE SET
         synced_value = excluded.synced_value,
         status = CASE WHEN sync_state.desired_value IS excluded.synced_value THEN 'synced' ELSE 'pending' END,
         last_error = NULL,
         synced_at = excluded.synced_at,
         updated_at = excluded.updated_at`,
      { ...keyParams(key), value: syncedValue, now },
    );
  }

  markFailed(key: RecordKey, error: string): void {
    this.db.run(
      `INSERT INTO sync_state (provider, record_name, record_type, status, last_error, updated_at)
       VALUES (:provider, :name, :type, 'failed', :error, :now)
       ON CONFLICT (provider, record_name, record_type) DO UPDATE SET
         status = 'failed', last_error = excluded.last_error, updated_at = excluded.updated_at`,
      { ...keyParams(key), error, now: isoNow(this.clock) },
    );
  }

  untrack(provider: DnsProviderName, recordName: string): number {
    return this.db.run(
      "DELETE FROM sync_state WHERE provider = :provider AND record_name = :recordName",
      { provider, recordName },
    ).changes;
  }

  forget(key: RecordKey): boolean {
    return (
      this.db.run(
        `DELETE FROM sync_state
         WHERE provider = :provider AND record_name = :name AND record_type = :type
           AND desired_value IS NULL AND synced_value IS NULL`,
        keyParams(key),
      ).changes > 0
    );
  }

  find(key: RecordKey): SyncState | null {
    const row = this.db.get(
      "SELECT * FROM sync_state WHERE provider = :provider AND record_name = :name AND record_type = :type",
      keyParams(key),
    );
    return row === undefined ? null : toState(row);
  }

  listByStatus(status: SyncStatus): SyncState[] {
    return this.db
      .all(`SELECT * FROM sync_state WHERE status = :status ${ORDER}`, { status })
      .map(toState);
  }

  listByName(recordName: string): SyncState[] {
    return this.db
      .all(`SELECT * FROM sync_state WHERE record_name = :recordName ${ORDER}`, { recordName })
      .map(toState);
  }

  listByZone(provider: DnsProviderName, zone: string): SyncState[] {
    return this.db
      .all(`SELECT * FROM sync_state WHERE provider = :provider AND zone = :zone ${ORDER}`, {
        provider,
        zone,
      })
      .map(toState);
  }

  listZones(provider: DnsProviderName): string[] {
    return this.db
      .all(
        `SELECT DISTINCT zone FROM sync_state WHERE provider = :provider AND zone IS NOT NULL
         ORDER BY zone`,
        { provider },
      )
      .map((row) => text(row, "zone"));
  }
}
