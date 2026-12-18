import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFakeClock } from "../../../test/helpers/clock.js";
import { createTestDatabase, seedHost } from "../../../test/helpers/database.js";
import { createEvent } from "../../domain/events.js";
import { createUlidGenerator } from "../../domain/ulid.js";
import { Database } from "./database.js";
import {
  backupTimestamp,
  createBackup,
  createBackupIfDue,
  newestBackupTime,
  runRetention,
} from "./maintenance.js";

const DAY = 86_400_000;

describe("runRetention", () => {
  it("deletes old update log entries, old processed events and expired sessions", () => {
    const { db, clock, repositories } = createTestDatabase();
    const host = seedHost(repositories);
    const context = {
      now: () => clock.now(),
      newId: createUlidGenerator(
        () => clock.now(),
        () => new Uint8Array(10),
      ),
    };
    const log = () =>
      repositories.updateLog.append({
        hostId: host.id,
        result: "good",
        message: "ok",
        sentIpv4: null,
        sentIpv6: null,
        callerIp: null,
        userAgent: null,
      });
    db.run(
      "INSERT INTO users (id, username, password_hash, role, created_at, updated_at) VALUES (1, 'admin', 'x', 'admin', 'now', 'now')",
    );
    const session = (id: string, expiresAt: string) =>
      db.run(
        `INSERT INTO sessions (id_hash, user_id, csrf_token, created_at, last_seen_at, expires_at)
         VALUES (:id, 1, 'csrf', 'now', 'now', :expiresAt)`,
        { id, expiresAt },
      );

    log();
    const oldEvent = createEvent("webhook.test", { message: "old" }, context);
    repositories.outbox.append(oldEvent);
    repositories.outbox.markProcessed(oldEvent.id);
    clock.advance(DAY);
    const pending = createEvent("webhook.test", { message: "pending" }, context);
    repositories.outbox.append(pending);
    clock.advance(60 * DAY);
    log();
    session("expired", new Date(clock.now() - 1).toISOString());
    session("valid", new Date(clock.now() + DAY).toISOString());

    const result = runRetention(db, repositories, clock, {
      updateLogDays: 30,
      processedEventDays: 30,
    });

    expect(result).toEqual({ updateLog: 1, events: 1, sessions: 1 });
    expect(repositories.updateLog.listRecent({ limit: 10 })).toHaveLength(1);
    expect(repositories.outbox.findDue(10).map((e) => e.event.id)).toEqual([pending.id]);
    expect(db.all("SELECT id_hash FROM sessions")).toEqual([{ id_hash: "valid" }]);
  });

  it("deletes nothing when everything is recent", () => {
    const { db, clock, repositories } = createTestDatabase();

    expect(
      runRetention(db, repositories, clock, { updateLogDays: 1, processedEventDays: 1 }),
    ).toEqual({
      updateLog: 0,
      events: 0,
      sessions: 0,
    });
  });
});

describe("backupTimestamp", () => {
  it("formats a compact, sortable UTC timestamp", () => {
    expect(backupTimestamp(Date.parse("2026-12-18T09:15:02.118Z"))).toBe("20261218T091502Z");
  });
});

describe("createBackup", () => {
  it("writes a readable copy of the database", () => {
    const { db, clock, repositories } = createTestDatabase();
    seedHost(repositories, { hostname: "home" });
    const directory = join(mkdtempSync(join(tmpdir(), "ddns-backup-")), "backups");

    const result = createBackup(db, clock, { directory, keep: 3 });

    expect(result).toEqual({
      path: join(directory, "ddns-manager-20261218T090000Z.db"),
      removed: [],
    });
    const copy = Database.open(result.path);
    try {
      expect(copy.all("SELECT hostname FROM hosts")).toEqual([{ hostname: "home" }]);
    } finally {
      copy.close();
    }
  });

  it("keeps only the newest backups and leaves other files alone", () => {
    const { db } = createTestDatabase();
    const clock = createFakeClock();
    const directory = mkdtempSync(join(tmpdir(), "ddns-backup-"));
    writeFileSync(join(directory, "notes.txt"), "keep me");
    writeFileSync(join(directory, "ddns-manager-manual.db"), "keep me too");

    const paths: string[] = [];
    let removed: readonly string[] = [];
    for (let i = 0; i < 4; i++) {
      const result = createBackup(db, clock, { directory, keep: 2 });
      paths.push(result.path);
      removed = result.removed;
      clock.advance(DAY);
    }

    expect(removed).toEqual([paths[1]]);
    expect(readdirSync(directory).sort()).toEqual([
      "ddns-manager-20261220T090000Z.db",
      "ddns-manager-20261221T090000Z.db",
      "ddns-manager-manual.db",
      "notes.txt",
    ]);
    expect(existsSync(paths[0] as string)).toBe(false);
  });

  it.each([0, -1, 1.5])("rejects keep=%d", (keep) => {
    const { db, clock } = createTestDatabase();

    expect(() => createBackup(db, clock, { directory: tmpdir(), keep })).toThrow(RangeError);
  });

  it("refuses to overwrite an existing backup", () => {
    const { db, clock } = createTestDatabase();
    const directory = mkdtempSync(join(tmpdir(), "ddns-backup-"));
    const { path } = createBackup(db, clock, { directory, keep: 2 });

    expect(() => createBackup(db, clock, { directory, keep: 2 })).toThrow(
      `backup ${path} already exists`,
    );
  });

  it("removes a partial file left over from an interrupted run", () => {
    const { db, clock } = createTestDatabase();
    const directory = mkdtempSync(join(tmpdir(), "ddns-backup-"));
    writeFileSync(join(directory, "ddns-manager-20261218T090000Z.db.partial"), "truncated");

    createBackup(db, clock, { directory, keep: 2 });

    expect(readdirSync(directory)).toEqual(["ddns-manager-20261218T090000Z.db"]);
  });

  it.skipIf(process.getuid?.() === 0)("leaves no file behind when writing fails", () => {
    const { db, clock } = createTestDatabase();
    const directory = mkdtempSync(join(tmpdir(), "ddns-backup-"));
    chmodSync(directory, 0o555);

    try {
      expect(() => createBackup(db, clock, { directory, keep: 2 })).toThrow();
      expect(readdirSync(directory)).toEqual([]);
    } finally {
      chmodSync(directory, 0o755);
    }
  });
});

describe("newestBackupTime", () => {
  it("returns null for a missing or empty directory", () => {
    const directory = mkdtempSync(join(tmpdir(), "ddns-backup-"));

    expect(newestBackupTime(join(directory, "missing"))).toBeNull();
    expect(newestBackupTime(directory)).toBeNull();
  });

  it("reads the time of the newest backup and ignores other files", () => {
    const directory = mkdtempSync(join(tmpdir(), "ddns-backup-"));
    for (const name of [
      "ddns-manager-20261216T120000Z.db",
      "ddns-manager-20261217T083015Z.db",
      "ddns-manager-20261218T000000Z.db.partial",
      "zzz.db",
    ]) {
      writeFileSync(join(directory, name), "");
    }
    mkdirSync(join(directory, "ddns-manager-manual"));

    expect(newestBackupTime(directory)).toBe(Date.parse("2026-12-17T08:30:15Z"));
  });
});

describe("createBackupIfDue", () => {
  const options = (directory: string) => ({ directory, keep: 3, minAgeMs: DAY });

  it("creates the first backup", () => {
    const { db, clock } = createTestDatabase();
    const directory = join(mkdtempSync(join(tmpdir(), "ddns-backup-")), "new");

    expect(createBackupIfDue(db, clock, options(directory))).toMatchObject({ removed: [] });
    expect(readdirSync(directory)).toHaveLength(1);
  });

  it("skips while the newest backup is recent and backs up once it is old enough", () => {
    const { db, clock } = createTestDatabase();
    const directory = mkdtempSync(join(tmpdir(), "ddns-backup-"));
    createBackup(db, clock, { directory, keep: 3 });

    clock.advance(DAY - 1000);
    expect(createBackupIfDue(db, clock, options(directory))).toEqual({
      skipped: "recent backup exists",
      newest: "2026-12-18T09:00:00.000Z",
    });

    clock.advance(1000);
    expect(createBackupIfDue(db, clock, options(directory))).toMatchObject({
      path: join(directory, "ddns-manager-20261219T090000Z.db"),
    });
  });
});
