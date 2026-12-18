import type { Migration } from "../migrator.js";

/**
 * Two-factor sign-in (TOTP). `users.totp_secret_enc` exists since 0001; it now
 * holds the encrypted secret during setup and afterwards. `totp_enabled_at` is
 * set once a first code was confirmed, `totp_last_step` stops a code from being
 * used twice. Recovery codes are stored as hashes and used once each.
 */
export const migration: Migration = {
  id: 5,
  name: "two-factor",
  sql: `
ALTER TABLE users ADD COLUMN totp_enabled_at TEXT;
ALTER TABLE users ADD COLUMN totp_last_step INTEGER;

CREATE TABLE recovery_codes (
  id         INTEGER PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  code_hash  TEXT NOT NULL,
  used_at    TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (user_id, code_hash)
) STRICT;
`,
};
