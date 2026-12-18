import { describe, expect, it } from "vitest";
import { createTestDatabase, seedHost } from "../../../../test/helpers/database.js";
import { MissingReferenceError } from "../../../application/errors.js";
import type { NewUpdateLogEntry } from "../../../application/ports.js";

const entry = (overrides: Partial<NewUpdateLogEntry> = {}): NewUpdateLogEntry => ({
  hostId: null,
  result: "badauth",
  message: "wrong credentials",
  sentIpv4: null,
  sentIpv6: null,
  callerIp: "198.51.100.9",
  userAgent: "curl/8.14.1",
  ...overrides,
});

describe("SqliteUpdateLogRepository", () => {
  it("appends entries with the current time", () => {
    const { repositories } = createTestDatabase();
    const host = seedHost(repositories);

    const stored = repositories.updateLog.append(
      entry({
        hostId: host.id,
        result: "good",
        message: "updated",
        sentIpv4: "203.0.113.7",
        sentIpv6: "2001:db8::1",
      }),
    );

    expect(stored).toEqual({
      id: 1,
      hostId: host.id,
      at: "2026-12-18T09:00:00.000Z",
      result: "good",
      message: "updated",
      sentIpv4: "203.0.113.7",
      sentIpv6: "2001:db8::1",
      callerIp: "198.51.100.9",
      userAgent: "curl/8.14.1",
    });
  });

  it("lists the newest entries first, optionally per host, limited", () => {
    const { repositories, clock } = createTestDatabase();
    const host = seedHost(repositories);
    const ids: number[] = [];
    for (const hostId of [host.id, null, host.id, host.id]) {
      ids.push(repositories.updateLog.append(entry({ hostId })).id);
      clock.advance(1000);
    }
    // same timestamp: the later id comes first
    clock.advance(-1000);
    const sameSecond = repositories.updateLog.append(entry({ hostId: host.id })).id;

    expect(repositories.updateLog.listRecent({ limit: 3 }).map((e) => e.id)).toEqual([
      sameSecond,
      ids[3],
      ids[2],
    ]);
    expect(
      repositories.updateLog.listRecent({ hostId: host.id, limit: 10 }).map((e) => e.id),
    ).toEqual([sameSecond, ids[3], ids[2], ids[0]]);
  });

  it("reports an unknown host as a missing reference", () => {
    const { repositories } = createTestDatabase();

    expect(() => repositories.updateLog.append(entry({ hostId: 99 }))).toThrow(
      new MissingReferenceError("host 99 does not exist"),
    );
  });

  it("deletes entries older than the cutoff", () => {
    const { repositories, clock } = createTestDatabase();
    repositories.updateLog.append(entry());
    clock.advance(1000);
    repositories.updateLog.append(entry());

    expect(repositories.updateLog.deleteBefore("2026-12-18T09:00:01.000Z")).toBe(1);
    expect(repositories.updateLog.listRecent({ limit: 10 })).toHaveLength(1);
  });

  it("filters by hosts and result and pages by id", () => {
    const { repositories } = createTestDatabase();
    const a = seedHost(repositories);
    const b = seedHost(repositories);
    const entry = (hostId: number | null, result: "good" | "badauth") =>
      repositories.updateLog.append({
        hostId,
        result,
        message: "",
        sentIpv4: null,
        sentIpv6: null,
        callerIp: null,
        userAgent: null,
      }).id;
    const ids = [
      entry(a.id, "good"),
      entry(b.id, "good"),
      entry(null, "badauth"),
      entry(a.id, "badauth"),
    ] as [number, number, number, number];
    const list = (query: Parameters<typeof repositories.updateLog.listRecent>[0]) =>
      repositories.updateLog.listRecent(query).map((e) => e.id);

    expect(list({ limit: 10 })).toEqual([...ids].reverse());
    expect(list({ limit: 10, hostIds: [a.id] })).toEqual([ids[3], ids[0]]);
    expect(list({ limit: 10, hostIds: [] })).toEqual([]);
    expect(list({ limit: 10, result: "badauth" })).toEqual([ids[3], ids[2]]);
    expect(list({ limit: 10, hostId: b.id })).toEqual([ids[1]]);
    expect(list({ limit: 2, beforeId: ids[3] })).toEqual([ids[2], ids[1]]);
  });

  it("orders by time, so imported older entries sort and page in their place", () => {
    const { repositories, clock } = createTestDatabase();
    clock.advance(60_000);
    const recent = repositories.updateLog.append(entry()).id;
    const older = repositories.updateLog.append(entry(), "2026-12-01T00:00:00.000Z").id;
    const oldest = repositories.updateLog.append(entry(), "2026-11-01T00:00:00.000Z").id;
    const list = (query: Parameters<typeof repositories.updateLog.listRecent>[0]) =>
      repositories.updateLog.listRecent(query).map((e) => e.id);

    expect(list({ limit: 10 })).toEqual([recent, older, oldest]);
    expect(list({ limit: 10, beforeId: recent })).toEqual([older, oldest]);
    expect(list({ limit: 10, beforeId: older })).toEqual([oldest]);
    expect(list({ limit: 10, beforeId: 999 })).toEqual([recent, older, oldest]);
  });
});
