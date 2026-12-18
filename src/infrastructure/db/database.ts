import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

export const IN_MEMORY = ":memory:";

/** Parameters for a statement; `undefined` is rejected because node:sqlite would silently store NULL. */
export type SqlParams = Readonly<Record<string, SQLInputValue>>;
export type SqlRow = Record<string, unknown>;

/** Constraint violations, translated from SQLite's extended result codes. */
export class ConstraintError extends Error {
  readonly kind: "unique" | "foreign_key" | "check" | "trigger";

  constructor(kind: ConstraintError["kind"], message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ConstraintError";
    this.kind = kind;
  }
}

const CONSTRAINT_KINDS: Readonly<Record<number, ConstraintError["kind"]>> = {
  275: "check", // SQLITE_CONSTRAINT_CHECK
  787: "foreign_key", // SQLITE_CONSTRAINT_FOREIGNKEY
  1555: "unique", // SQLITE_CONSTRAINT_PRIMARYKEY
  1811: "trigger", // SQLITE_CONSTRAINT_TRIGGER
  2067: "unique", // SQLITE_CONSTRAINT_UNIQUE
};

/** SQLite reports `ON DELETE RESTRICT` violations with the trigger code, so the message decides. */
const FOREIGN_KEY_MESSAGE = "FOREIGN KEY constraint failed";

function translateError(error: unknown): unknown {
  const { errcode, message } = error as { errcode?: unknown; message?: unknown };
  const kind =
    message === FOREIGN_KEY_MESSAGE
      ? "foreign_key"
      : typeof errcode === "number"
        ? CONSTRAINT_KINDS[errcode]
        : undefined;
  return kind === undefined
    ? error
    : new ConstraintError(kind, message as string, { cause: error });
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as { then?: unknown } | null)?.then === "function";
}

function checkParams(params: SqlParams): SqlParams {
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) {
      throw new TypeError(`SQL parameter "${key}" is undefined`);
    }
  }
  return params;
}

/**
 * Thin wrapper around node:sqlite: applies the pragmas, caches prepared
 * statements, translates constraint errors and supports nested transactions
 * (savepoints). All calls are synchronous, so a transaction can never interleave
 * with another request.
 */
export class Database {
  readonly path: string;
  readonly #db: DatabaseSync;
  readonly #statements = new Map<string, StatementSync>();
  #depth = 0;

  private constructor(path: string, db: DatabaseSync) {
    this.path = path;
    this.#db = db;
  }

  /** Opens (and creates) the database file; `":memory:"` opens a private in-memory database. */
  static open(path: string): Database {
    if (path !== IN_MEMORY) {
      mkdirSync(dirname(path), { recursive: true });
    }
    const db = new DatabaseSync(path);
    // auto_vacuum only takes effect before the first table is created, i.e. for new files.
    db.exec("PRAGMA auto_vacuum = INCREMENTAL");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA busy_timeout = 5000");
    if (path !== IN_MEMORY) {
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = NORMAL");
    }
    return new Database(path, db);
  }

  /** Executes one or more statements without parameters (DDL, pragmas). */
  exec(sql: string): void {
    try {
      this.#db.exec(sql);
    } catch (error) {
      throw translateError(error);
    }
  }

  run(sql: string, params: SqlParams = {}): { changes: number; lastInsertRowid: number } {
    try {
      const result = this.#prepare(sql).run(checkParams(params));
      return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
    } catch (error) {
      throw translateError(error);
    }
  }

  get(sql: string, params: SqlParams = {}): SqlRow | undefined {
    return this.#prepare(sql).get(checkParams(params)) as SqlRow | undefined;
  }

  all(sql: string, params: SqlParams = {}): SqlRow[] {
    return this.#prepare(sql).all(checkParams(params)) as SqlRow[];
  }

  /**
   * Runs `fn` in a transaction (a savepoint when nested) and commits on success.
   * Any exception, including a failing COMMIT, rolls back everything `fn` did
   * and is rethrown. `fn` must be synchronous: work after an `await` would run
   * outside the transaction, so a returned promise is rejected.
   */
  transaction<T>(fn: () => T): T {
    const depth = this.#depth;
    const savepoint = `sp_${depth}`;
    this.exec(depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${savepoint}`);
    this.#depth = depth + 1;
    try {
      const result = fn();
      if (isThenable(result)) {
        // The async remainder cannot be stopped; keep its rejection from crashing the process.
        Promise.resolve(result).catch(() => undefined);
        throw new TypeError(
          "transaction callbacks must be synchronous (do not pass an async function)",
        );
      }
      this.exec(depth === 0 ? "COMMIT" : `RELEASE ${savepoint}`);
      return result;
    } catch (error) {
      this.#rollback(depth === 0 ? "ROLLBACK" : `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
      throw error;
    } finally {
      this.#depth = depth;
    }
  }

  /** Rolls back; ignores the error SQLite raises if it already ended the transaction itself. */
  #rollback(sql: string): void {
    try {
      this.exec(sql);
    } catch {
      // nothing left to roll back
    }
  }

  get inTransaction(): boolean {
    return this.#depth > 0;
  }

  close(): void {
    this.#statements.clear();
    this.#db.close();
  }

  #prepare(sql: string): StatementSync {
    let statement = this.#statements.get(sql);
    if (statement === undefined) {
      statement = this.#db.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }
}
