/**
 * Reads the SQLite database of the Go docker-ddns-server (GORM models `hosts`,
 * `c_names` and `logs`) without changing it. Soft-deleted rows are left out.
 */
import { DatabaseSync } from "node:sqlite";
import type {
  LegacyCname,
  LegacyData,
  LegacyHost,
  LegacyLog,
} from "../../application/legacy-import.js";

/** The file is not a docker-ddns-server database, or cannot be read. */
export class LegacyDatabaseError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LegacyDatabaseError";
  }
}

type Row = Record<string, unknown>;

const REQUIRED_TABLES = ["hosts", "c_names", "logs"];

export function readLegacyDatabase(path: string): LegacyData {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path, { readOnly: true });
  } catch (error) {
    throw new LegacyDatabaseError(`cannot open ${path}: ${(error as Error).message}`, {
      cause: error,
    });
  }
  try {
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => row["name"]),
    );
    const missing = REQUIRED_TABLES.filter((table) => !tables.has(table));
    if (missing.length > 0) {
      throw new LegacyDatabaseError(
        `${path} is not a docker-ddns-server database (missing tables: ${missing.join(", ")})`,
      );
    }
    const rows = (sql: string) => db.prepare(sql).all() as Row[];
    return {
      hosts: rows(
        "SELECT id, hostname, domain, ip, ttl, last_update, user_name, password FROM hosts WHERE deleted_at IS NULL ORDER BY id",
      ).map(toHost),
      cnames: rows(
        "SELECT id, hostname, target_id, ttl FROM c_names WHERE deleted_at IS NULL ORDER BY id",
      ).map(toCname),
      logs: rows(
        "SELECT id, status, message, host_id, sent_ip, caller_ip, time_stamp, user_agent FROM logs WHERE deleted_at IS NULL ORDER BY id",
      ).map(toLog),
    };
  } catch (error) {
    if (error instanceof LegacyDatabaseError) throw error;
    throw new LegacyDatabaseError(`cannot read ${path}: ${(error as Error).message}`, {
      cause: error,
    });
  } finally {
    db.close();
  }
}

const text = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);
const integer = (value: unknown): number | null => {
  const number = Number(value);
  return value === null || value === undefined || !Number.isSafeInteger(number) ? null : number;
};

function toHost(row: Row): LegacyHost {
  return {
    id: integer(row["id"]) as number,
    hostname: String(row["hostname"]), // NOT NULL in the legacy schema
    domain: String(row["domain"]), // NOT NULL in the legacy schema
    ip: text(row["ip"]),
    ttl: integer(row["ttl"]),
    lastUpdate: legacyTime(row["last_update"]),
    userName: text(row["user_name"]),
    password: text(row["password"]),
  };
}

function toCname(row: Row): LegacyCname {
  return {
    id: integer(row["id"]) as number,
    hostname: String(row["hostname"]), // NOT NULL in the legacy schema
    targetId: integer(row["target_id"]),
    ttl: integer(row["ttl"]),
  };
}

function toLog(row: Row): LegacyLog {
  const status = row["status"];
  return {
    id: integer(row["id"]) as number,
    hostId: integer(row["host_id"]),
    ok: status === 1 || status === 1n || status === "1" || status === "true",
    message: text(row["message"]) ?? "",
    sentIp: text(row["sent_ip"]),
    callerIp: text(row["caller_ip"]),
    at: legacyTime(row["time_stamp"]),
    userAgent: text(row["user_agent"]),
  };
}

const GO_TIME = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?\s*(Z|[+-]\d{2}:?\d{2})?$/;

/**
 * A GORM time (`2026-09-23 08:40:00.745936937+00:00`) as ISO 8601 in UTC with
 * milliseconds; `null` for anything else. Times without zone are taken as UTC.
 */
export function legacyTime(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = GO_TIME.exec(value.trim());
  if (match === null) return null;
  const [, date, time, fraction = "", zone = "Z"] = match;
  const millis = fraction.padEnd(3, "0").slice(0, 3);
  const offset = zone === "Z" ? "Z" : `${zone.slice(0, 3)}:${zone.slice(-2)}`;
  const parsed = Date.parse(`${date}T${time}.${millis}${offset}`);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}
