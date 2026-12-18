import type { Migration } from "../migrator.js";

/**
 * Remembers the provider zone of every synced record set, so a record can
 * still be deleted (and reconciled) after its domain is gone.
 */
export const migration: Migration = {
  id: 2,
  name: "sync-state-zone",
  sql: `
ALTER TABLE sync_state ADD COLUMN zone TEXT;
CREATE INDEX sync_state_zone ON sync_state (provider, zone);
`,
};
