import { afterEach, describe, expect, it } from "vitest";
import { START } from "../../../test/helpers/clock.js";
import { Database, IN_MEMORY } from "./database.js";
import { MIGRATIONS } from "./migrations/index.js";
import { checksum, type Migration, MigrationError, migrate } from "./migrator.js";

const one: Migration = { id: 1, name: "one", sql: "CREATE TABLE a (x INTEGER) STRICT;" };
const two: Migration = { id: 2, name: "two", sql: "CREATE TABLE b (y INTEGER) STRICT;" };
const now = () => START;

const open: Database[] = [];
function memory(): Database {
  const db = Database.open(IN_MEMORY);
  open.push(db);
  return db;
}
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

const tables = (db: Database) =>
  db
    .all("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .map((row) => row["name"]);

describe("migrate", () => {
  it("applies pending migrations in order and records them", () => {
    const db = memory();

    expect(migrate(db, [one, two], now)).toEqual([one, two]);
    expect(tables(db)).toEqual(["a", "b", "schema_migrations"]);
    expect(db.all("SELECT * FROM schema_migrations")).toEqual([
      { id: 1, name: "one", checksum: checksum(one.sql), applied_at: "2026-12-18T09:00:00.000Z" },
      { id: 2, name: "two", checksum: checksum(two.sql), applied_at: "2026-12-18T09:00:00.000Z" },
    ]);
  });

  it("only applies what is new", () => {
    const db = memory();
    migrate(db, [one], now);

    expect(migrate(db, [one, two], now)).toEqual([two]);
    expect(migrate(db, [one, two], now)).toEqual([]);
  });

  it("rolls back a failing migration completely", () => {
    const db = memory();
    const broken: Migration = {
      id: 2,
      name: "broken",
      sql: "CREATE TABLE c (z INTEGER) STRICT; NOT SQL;",
    };

    expect(() => migrate(db, [one, broken], now)).toThrow(/syntax error/);
    expect(tables(db)).toEqual(["a", "schema_migrations"]);
    expect(db.all("SELECT id FROM schema_migrations")).toEqual([{ id: 1 }]);
  });

  it("refuses migrations with gaps or wrong order", () => {
    const db = memory();

    expect(() => migrate(db, [two], now)).toThrow(
      new MigrationError("migration ids must be consecutive from 1, found 2 at position 1"),
    );
  });

  it("refuses a database that has migrations this version does not know", () => {
    const db = memory();
    migrate(db, [one, two], now);

    expect(() => migrate(db, [one], now)).toThrow(
      "database has migration 2 (two), which this version does not know; refusing to start",
    );
  });

  it("refuses a migration that was changed after it was applied", () => {
    const db = memory();
    migrate(db, [one], now);

    expect(() => migrate(db, [{ ...one, sql: `${one.sql} -- edited` }], now)).toThrow(
      "migration 1 (one) was changed after it had been applied",
    );
  });

  it("applies the real migrations to an empty database", () => {
    const db = memory();

    expect(migrate(db, MIGRATIONS, now).map((m) => m.name)).toEqual([
      "initial",
      "sync-state-zone",
      "webhook-queue",
      "audit-username",
      "two-factor",
      "update-secret-copy",
    ]);
    expect(tables(db)).toEqual([
      "audit_log",
      "cnames",
      "domains",
      "hosts",
      "outbox_events",
      "recovery_codes",
      "schema_migrations",
      "sessions",
      "settings",
      "sqlite_sequence",
      "sync_state",
      "update_log",
      "users",
      "webhook_deliveries",
      "webhook_queue",
      "webhooks",
    ]);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });

  it("fills in the user names of existing audit entries (migration 4)", () => {
    const db = memory();
    migrate(db, MIGRATIONS.slice(0, 3), now);
    db.exec(`
INSERT INTO users (id, username, password_hash, role, must_change_password, created_at, updated_at)
VALUES (1, 'admin', '$x', 'admin', 0, 'T', 'T');
INSERT INTO audit_log (user_id, action, entity, at) VALUES (1, 'auth.login', 'user', 'T');
INSERT INTO audit_log (user_id, action, entity, at) VALUES (NULL, 'user.created', 'user', 'T');
`);

    migrate(db, MIGRATIONS, now);

    expect(db.all("SELECT user_id, username FROM audit_log ORDER BY id")).toEqual([
      { user_id: 1, username: "admin" },
      { user_id: null, username: null },
    ]);
  });
});
