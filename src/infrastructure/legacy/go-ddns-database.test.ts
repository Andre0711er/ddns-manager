import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { createLegacyDatabase, LEGACY_SAMPLE } from "../../../test/helpers/legacy-database.js";
import { LegacyDatabaseError, legacyTime, readLegacyDatabase } from "./go-ddns-database.js";

describe("readLegacyDatabase", () => {
  it("reads hosts, CNAMEs and logs, leaving out deleted rows", () => {
    const data = readLegacyDatabase(createLegacyDatabase(LEGACY_SAMPLE));

    expect(data.hosts).toEqual([
      {
        id: 1,
        hostname: "home",
        domain: "dyndns.example.com",
        ip: "203.0.113.10",
        ttl: 60,
        lastUpdate: "2026-12-17T07:30:00.123Z",
        userName: "home",
        password: "home-secret",
      },
      {
        id: 2,
        hostname: "office",
        domain: "dyndns.example.com",
        ip: "2001:db8::10",
        ttl: 300,
        lastUpdate: "2026-12-16T10:00:00.000Z",
        userName: "office",
        password: "office-secret",
      },
    ]);
    expect(data.cnames).toEqual([{ id: 1, hostname: "www", targetId: 1, ttl: 60 }]);
    expect(data.logs).toEqual([
      {
        id: 1,
        hostId: 1,
        ok: true,
        message: "No changes made",
        sentIp: "203.0.113.10",
        callerIp: "203.0.113.10",
        at: "2026-12-17T07:30:00.123Z",
        userAgent: "curl/8.5.0",
      },
      {
        id: 2,
        hostId: 2,
        ok: false,
        message: "Wrong password",
        sentIp: null,
        callerIp: "198.51.100.7",
        at: "2026-12-17T08:00:00.000Z",
        userAgent: "curl/8.5.0",
      },
    ]);
  });

  it("copes with empty columns and other encodings of the status", () => {
    const data = readLegacyDatabase(
      createLegacyDatabase(`
INSERT INTO hosts (id, hostname, domain) VALUES (1, 'bare', 'dyndns.example.com');
INSERT INTO c_names (id, hostname) VALUES (1, 'alias');
INSERT INTO logs (id, status) VALUES (1, 'true'), (2, '1'), (3, NULL), (4, 'false');
`),
    );

    expect(data.hosts[0]).toEqual({
      id: 1,
      hostname: "bare",
      domain: "dyndns.example.com",
      ip: null,
      ttl: null,
      lastUpdate: null,
      userName: null,
      password: null,
    });
    expect(data.cnames[0]).toEqual({ id: 1, hostname: "alias", targetId: null, ttl: null });
    expect(data.logs.map((log) => log.ok)).toEqual([true, true, false, false]);
    expect(data.logs[2]).toMatchObject({ message: "", hostId: null, at: null });
  });

  it("does not change the file", () => {
    const path = createLegacyDatabase(LEGACY_SAMPLE);
    readLegacyDatabase(path);

    const db = new DatabaseSync(path);
    try {
      expect(db.prepare("SELECT count(*) AS n FROM hosts").get()).toEqual({ n: 3 });
    } finally {
      db.close();
    }
  });

  it("refuses other databases and unreadable files", () => {
    const other = join(mkdtempSync(join(tmpdir(), "ddns-legacy-")), "other.db");
    const db = new DatabaseSync(other);
    db.exec("CREATE TABLE hosts (id INTEGER)");
    db.close();

    expect(() => readLegacyDatabase(other)).toThrow(
      new LegacyDatabaseError(
        `${other} is not a docker-ddns-server database (missing tables: c_names, logs)`,
      ),
    );
    expect(() => readLegacyDatabase(join(tmpdir(), "does-not-exist", "ddns.db"))).toThrow(
      /^cannot open .*ddns\.db: /,
    );

    const broken = join(mkdtempSync(join(tmpdir(), "ddns-legacy-")), "broken.db");
    const brokenDb = new DatabaseSync(broken);
    brokenDb.exec(
      "CREATE TABLE hosts (id INTEGER); CREATE TABLE c_names (id INTEGER); CREATE TABLE logs (id INTEGER);",
    );
    brokenDb.close();
    expect(() => readLegacyDatabase(broken)).toThrow(/^cannot read .*broken\.db: no such column/);
  });
});

describe("legacyTime", () => {
  it.each([
    ["2026-09-23 08:40:00.745936937+00:00", "2026-09-23T08:40:00.745Z"],
    ["2026-09-23 10:40:00+02:00", "2026-09-23T08:40:00.000Z"],
    ["2026-09-23T08:40:00.5Z", "2026-09-23T08:40:00.500Z"],
    ["2026-09-23 08:40:00", "2026-09-23T08:40:00.000Z"],
    ["2026-09-23 08:40:00 -0130", "2026-09-23T10:10:00.000Z"],
  ])("reads %s", (input, expected) => {
    expect(legacyTime(input)).toBe(expected);
  });

  it.each([null, 1_700_000_000, "", "yesterday", "2026-13-45 99:99:99"])(
    "gives null for %j",
    (input) => {
      expect(legacyTime(input)).toBeNull();
    },
  );
});
