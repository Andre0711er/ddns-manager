import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConstraintError, Database, IN_MEMORY } from "./database.js";

const open: Database[] = [];
function memory(): Database {
  const db = Database.open(IN_MEMORY);
  open.push(db);
  db.exec(`CREATE TABLE parent (id INTEGER PRIMARY KEY) STRICT;
    CREATE TABLE item (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      amount INTEGER NOT NULL DEFAULT 0 CHECK (amount >= 0),
      parent_id INTEGER REFERENCES parent (id)
    ) STRICT;
    CREATE TRIGGER no_reserved BEFORE INSERT ON item WHEN NEW.name = 'reserved'
    BEGIN SELECT RAISE(ABORT, 'reserved name'); END;`);
  return db;
}
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

const names = (db: Database) =>
  db.all("SELECT name FROM item ORDER BY id").map((row) => row["name"]);

describe("Database.open", () => {
  it("enables foreign keys and incremental auto-vacuum in memory", () => {
    const db = memory();

    expect(db.get("PRAGMA foreign_keys")).toEqual({ foreign_keys: 1 });
    expect(db.get("PRAGMA auto_vacuum")).toEqual({ auto_vacuum: 2 });
    expect(db.path).toBe(IN_MEMORY);
  });

  it("creates the directory and uses WAL for files", () => {
    const path = join(mkdtempSync(join(tmpdir(), "ddns-db-")), "nested", "dir", "test.db");
    const db = Database.open(path);
    open.push(db);

    expect(existsSync(path)).toBe(true);
    expect(db.get("PRAGMA journal_mode")).toEqual({ journal_mode: "wal" });
    expect(db.get("PRAGMA busy_timeout")).toEqual({ timeout: 5000 });
  });
});

describe("statements", () => {
  it("runs, reads and reports changes and row ids", () => {
    const db = memory();

    expect(db.run("INSERT INTO item (name) VALUES (:name)", { name: "a" })).toEqual({
      changes: 1,
      lastInsertRowid: 1,
    });
    expect(db.get("SELECT name, amount FROM item WHERE id = :id", { id: 1 })).toEqual({
      name: "a",
      amount: 0,
    });
    expect(db.get("SELECT name FROM item WHERE id = :id", { id: 2 })).toBeUndefined();
    expect(db.all("SELECT name FROM item")).toEqual([{ name: "a" }]);
  });

  it("reuses prepared statements", () => {
    const db = memory();
    for (const name of ["a", "b", "c"]) db.run("INSERT INTO item (name) VALUES (:name)", { name });

    expect(names(db)).toEqual(["a", "b", "c"]);
  });

  it("rejects undefined parameters instead of storing NULL", () => {
    const db = memory();

    expect(() =>
      db.run("INSERT INTO item (name) VALUES (:name)", { name: undefined as never }),
    ).toThrow('SQL parameter "name" is undefined');
    expect(() =>
      db.get("SELECT * FROM item WHERE name = :name", { name: undefined as never }),
    ).toThrow(TypeError);
    expect(() =>
      db.all("SELECT * FROM item WHERE name = :name", { name: undefined as never }),
    ).toThrow(TypeError);
  });

  it.each([
    ["unique", "INSERT INTO item (name) VALUES ('dup')"],
    ["check", "INSERT INTO item (name, amount) VALUES ('x', -1)"],
    ["foreign_key", "INSERT INTO item (name, parent_id) VALUES ('x', 42)"],
    ["trigger", "INSERT INTO item (name) VALUES ('reserved')"],
    ["unique", "INSERT INTO parent (id) VALUES (1)"],
  ])("translates a %s violation into a ConstraintError", (kind, sql) => {
    const db = memory();
    db.exec("INSERT INTO item (name) VALUES ('dup'); INSERT INTO parent (id) VALUES (1);");

    let error: unknown;
    try {
      db.run(sql);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConstraintError);
    expect(error).toMatchObject({ kind, name: "ConstraintError" });
    expect((error as Error).cause).toMatchObject({ code: "ERR_SQLITE_ERROR" });
  });

  it("reports ON DELETE RESTRICT as a foreign key violation (SQLite uses the trigger code for it)", () => {
    const db = memory();
    db.exec(`CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent (id) ON DELETE RESTRICT) STRICT;
      INSERT INTO parent (id) VALUES (1); INSERT INTO child (parent_id) VALUES (1);`);

    expect(() => db.run("DELETE FROM parent WHERE id = 1")).toThrow(
      expect.objectContaining({ name: "ConstraintError", kind: "foreign_key" }),
    );
  });

  it("translates constraint violations in exec as well", () => {
    const db = memory();

    expect(() => db.exec("INSERT INTO item (name) VALUES ('reserved')")).toThrow(ConstraintError);
  });

  it("passes other errors through unchanged", () => {
    const db = memory();

    expect(() => db.run("INSERT INTO missing (x) VALUES (1)")).toThrow(/no such table/);
    expect(() => db.exec("NOT SQL")).toThrow(expect.objectContaining({ code: "ERR_SQLITE_ERROR" }));
    expect(() => db.exec("NOT SQL")).not.toThrow(ConstraintError);
  });
});

describe("transaction", () => {
  it("commits and returns the result", () => {
    const db = memory();

    const result = db.transaction(() => {
      expect(db.inTransaction).toBe(true);
      db.run("INSERT INTO item (name) VALUES ('a')");
      return 42;
    });

    expect(result).toBe(42);
    expect(db.inTransaction).toBe(false);
    expect(names(db)).toEqual(["a"]);
  });

  it("rolls back everything on error and rethrows", () => {
    const db = memory();

    expect(() =>
      db.transaction(() => {
        db.run("INSERT INTO item (name) VALUES ('a')");
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(names(db)).toEqual([]);
    expect(db.inTransaction).toBe(false);
  });

  it("rolls back only the inner part of a nested transaction", () => {
    const db = memory();

    db.transaction(() => {
      db.run("INSERT INTO item (name) VALUES ('outer')");
      expect(() =>
        db.transaction(() => {
          db.run("INSERT INTO item (name) VALUES ('inner')");
          throw new Error("inner failed");
        }),
      ).toThrow("inner failed");
      db.transaction(() => db.run("INSERT INTO item (name) VALUES ('second')"));
    });

    expect(names(db)).toEqual(["outer", "second"]);
  });

  it("rolls back and stays usable when COMMIT itself fails", () => {
    const db = memory();

    expect(() =>
      db.transaction(() => {
        db.exec("PRAGMA defer_foreign_keys = ON");
        db.run("INSERT INTO item (name, parent_id) VALUES ('orphan', 42)");
      }),
    ).toThrow(expect.objectContaining({ name: "ConstraintError", kind: "foreign_key" }));
    expect(db.inTransaction).toBe(false);
    expect(names(db)).toEqual([]);

    db.transaction(() => db.run("INSERT INTO item (name) VALUES ('after')"));
    expect(names(db)).toEqual(["after"]);
  });

  it("keeps the outer transaction usable when an inner RELEASE fails", () => {
    const db = memory();

    db.transaction(() => {
      db.run("INSERT INTO item (name) VALUES ('outer')");
      expect(() =>
        db.transaction(() => {
          db.exec("RELEASE sp_1"); // ends the savepoint early, so the wrapper's RELEASE fails
          db.run("INSERT INTO item (name) VALUES ('inner')");
        }),
      ).toThrow(/no such savepoint/);
      expect(db.inTransaction).toBe(true);
    });

    expect(names(db)).toEqual(["outer", "inner"]);
  });

  it("rejects async callbacks and rolls back their synchronous part", async () => {
    const db = memory();

    expect(() =>
      db.transaction(async () => {
        db.run("INSERT INTO item (name) VALUES ('sync part')");
        await Promise.resolve();
        throw new Error("rejected later");
      }),
    ).toThrow("transaction callbacks must be synchronous (do not pass an async function)");
    await Promise.resolve();
    expect(names(db)).toEqual([]);
    expect(db.inTransaction).toBe(false);
  });

  it("rolls back nested work when the outer transaction fails", () => {
    const db = memory();

    expect(() =>
      db.transaction(() => {
        db.transaction(() => db.run("INSERT INTO item (name) VALUES ('inner')"));
        throw new Error("outer failed");
      }),
    ).toThrow("outer failed");
    expect(names(db)).toEqual([]);
  });
});
