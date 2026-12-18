import { createHash } from "node:crypto";
import type { Database } from "./database.js";

export interface Migration {
  /** Consecutive, starting at 1. */
  readonly id: number;
  readonly name: string;
  readonly sql: string;
}

export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MigrationError";
  }
}

export function checksum(sql: string): string {
  return createHash("sha256").update(sql).digest("hex");
}

/**
 * Applies pending migrations, each in its own transaction, and returns the ones
 * applied. Refuses to run if an applied migration was changed or is unknown
 * (e.g. the database belongs to a newer version of the application).
 */
export function migrate(
  db: Database,
  migrations: readonly Migration[],
  now: () => number,
): Migration[] {
  migrations.forEach((migration, index) => {
    if (migration.id !== index + 1) {
      throw new MigrationError(
        `migration ids must be consecutive from 1, found ${migration.id} at position ${index + 1}`,
      );
    }
  });

  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    id         INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    checksum   TEXT NOT NULL,
    applied_at TEXT NOT NULL
  ) STRICT`);

  const applied = db.all("SELECT id, name, checksum FROM schema_migrations ORDER BY id");
  for (const row of applied) {
    const known = migrations[(row["id"] as number) - 1];
    if (known === undefined) {
      throw new MigrationError(
        `database has migration ${row["id"]} (${row["name"]}), which this version does not know; refusing to start`,
      );
    }
    if (checksum(known.sql) !== row["checksum"]) {
      throw new MigrationError(
        `migration ${known.id} (${known.name}) was changed after it had been applied`,
      );
    }
  }

  const pending = migrations.slice(applied.length);
  for (const migration of pending) {
    db.transaction(() => {
      db.exec(migration.sql);
      db.run(
        "INSERT INTO schema_migrations (id, name, checksum, applied_at) VALUES (:id, :name, :checksum, :at)",
        {
          id: migration.id,
          name: migration.name,
          checksum: checksum(migration.sql),
          at: new Date(now()).toISOString(),
        },
      );
    });
  }
  return pending;
}
