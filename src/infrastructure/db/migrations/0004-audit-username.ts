import type { Migration } from "../migrator.js";

/**
 * Keeps the acting user's name in each audit entry, so the log still shows who
 * did something after that user is deleted (`user_id` is then set to NULL).
 */
export const migration: Migration = {
  id: 4,
  name: "audit-username",
  sql: `
ALTER TABLE audit_log ADD COLUMN username TEXT;
UPDATE audit_log
   SET username = (SELECT users.username FROM users WHERE users.id = audit_log.user_id)
 WHERE user_id IS NOT NULL;
`,
};
