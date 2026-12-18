import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Clock, OutboxRepository, UpdateLogRepository } from "../../application/ports.js";
import type { Database } from "./database.js";

const DAY_MS = 86_400_000;

export interface RetentionOptions {
  /** Update log entries older than this are deleted. */
  readonly updateLogDays: number;
  /** Processed outbox events (and their webhook deliveries) older than this are deleted. */
  readonly processedEventDays: number;
}

export interface RetentionResult {
  readonly updateLog: number;
  readonly events: number;
  readonly sessions: number;
}

/** Deletes old log data and expired sessions, then returns freed pages to the file system. */
export function runRetention(
  db: Database,
  repositories: { readonly updateLog: UpdateLogRepository; readonly outbox: OutboxRepository },
  clock: Clock,
  options: RetentionOptions,
): RetentionResult {
  const now = clock.now();
  const cutoff = (days: number) => new Date(now - days * DAY_MS).toISOString();
  const result = db.transaction(() => ({
    updateLog: repositories.updateLog.deleteBefore(cutoff(options.updateLogDays)),
    events: repositories.outbox.deleteProcessedBefore(cutoff(options.processedEventDays)),
    sessions: db.run("DELETE FROM sessions WHERE expires_at < :now", {
      now: new Date(now).toISOString(),
    }).changes,
  }));
  db.exec("PRAGMA incremental_vacuum");
  return result;
}

export interface BackupOptions {
  readonly directory: string;
  /** Number of backups to keep; older ones are deleted. */
  readonly keep: number;
}

export interface BackupResult {
  readonly path: string;
  readonly removed: readonly string[];
}

const BACKUP_PREFIX = "ddns-manager-";
const BACKUP_PATTERN = /^ddns-manager-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z\.db$/;
const PARTIAL_SUFFIX = ".partial";

/** `2026-12-18T09:15:02.118Z` → `20261218T091502Z` */
export function backupTimestamp(ms: number): string {
  return new Date(ms)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
}

/** Our backups in the directory, oldest first (names sort chronologically). */
function listBackups(directory: string): string[] {
  return existsSync(directory)
    ? readdirSync(directory)
        .filter((name) => BACKUP_PATTERN.test(name))
        .sort()
    : [];
}

/** Time of the newest backup in `directory`, or `null` if there is none. */
export function newestBackupTime(directory: string): number | null {
  const newest = listBackups(directory).at(-1);
  const match = newest === undefined ? null : BACKUP_PATTERN.exec(newest);
  if (match === null) {
    return null;
  }
  const [, year, month, day, hour, minute, second] = match.map(Number) as number[];
  return Date.UTC(year as number, (month as number) - 1, day, hour, minute, second);
}

/**
 * Writes a consistent copy of the database with `VACUUM INTO` and deletes the
 * oldest backups beyond `keep`. The copy is written under a temporary name and
 * renamed only when complete, so an interrupted run never leaves a file that
 * looks like a valid backup. Only files named like our backups are touched.
 */
export function createBackup(db: Database, clock: Clock, options: BackupOptions): BackupResult {
  if (!Number.isInteger(options.keep) || options.keep < 1) {
    throw new RangeError(`keep must be a positive integer, got ${options.keep}`);
  }
  mkdirSync(options.directory, { recursive: true });
  const path = join(options.directory, `${BACKUP_PREFIX}${backupTimestamp(clock.now())}.db`);
  if (existsSync(path)) {
    throw new Error(`backup ${path} already exists`);
  }
  const partial = `${path}${PARTIAL_SUFFIX}`;
  rmSync(partial, { force: true }); // left over from an interrupted run
  try {
    db.run("VACUUM INTO :path", { path: partial });
    renameSync(partial, path);
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  }

  const backups = listBackups(options.directory);
  const removed = backups
    .slice(0, Math.max(0, backups.length - options.keep))
    .map((name) => join(options.directory, name));
  for (const file of removed) {
    rmSync(file);
  }
  return { path, removed };
}

/**
 * Creates a backup only if the newest one is at least `minAgeMs` old, so that
 * restarts do not replace older backups with near-identical copies.
 */
export function createBackupIfDue(
  db: Database,
  clock: Clock,
  options: BackupOptions & { readonly minAgeMs: number },
): BackupResult | { readonly skipped: "recent backup exists"; readonly newest: string } {
  const newest = newestBackupTime(options.directory);
  if (newest !== null && clock.now() - newest < options.minAgeMs) {
    return { skipped: "recent backup exists", newest: new Date(newest).toISOString() };
  }
  return createBackup(db, clock, options);
}
