import type { Migration } from "../migrator.js";

/**
 * An encrypted copy of each host's update secret (AES-GCM with the app
 * secret), so its owner can show the client configuration again after
 * confirming their password. `update_secret_hash` stays what the update API
 * checks. Hosts from before this migration have no copy until they get a new
 * secret or the legacy import stores one.
 */
export const migration: Migration = {
  id: 6,
  name: "update-secret-copy",
  sql: `
ALTER TABLE hosts ADD COLUMN update_secret_enc TEXT;
`,
};
