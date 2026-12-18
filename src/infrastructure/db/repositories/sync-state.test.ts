import { describe, expect, it } from "vitest";
import { createTestDatabase } from "../../../../test/helpers/database.js";
import type { RecordKey } from "../../../application/ports.js";

const key: RecordKey = {
  provider: "hetzner",
  recordName: "home.dyndns.example.com",
  recordType: "A",
};

describe("SqliteSyncStateRepository", () => {
  it("tracks a record from desired to synced", () => {
    const { repositories, clock } = createTestDatabase();

    repositories.syncState.setDesired(key, "203.0.113.7");
    expect(repositories.syncState.find(key)).toEqual({
      ...key,
      desiredValue: "203.0.113.7",
      syncedValue: null,
      status: "pending",
      lastError: null,
      syncedAt: null,
      updatedAt: "2026-12-18T09:00:00.000Z",
    });

    clock.advance(1000);
    repositories.syncState.markSynced(key, "203.0.113.7");
    expect(repositories.syncState.find(key)).toMatchObject({
      status: "synced",
      syncedValue: "203.0.113.7",
      syncedAt: "2026-12-18T09:00:01.000Z",
    });

    repositories.syncState.setDesired(key, "203.0.113.7");
    expect(repositories.syncState.find(key)?.status).toBe("synced");

    repositories.syncState.setDesired(key, "203.0.113.8");
    expect(repositories.syncState.find(key)?.status).toBe("pending");
  });

  it("stays pending when the desired value changed while syncing", () => {
    const { repositories } = createTestDatabase();
    repositories.syncState.setDesired(key, "203.0.113.8");

    repositories.syncState.markSynced(key, "203.0.113.7");

    expect(repositories.syncState.find(key)).toMatchObject({
      status: "pending",
      syncedValue: "203.0.113.7",
    });
  });

  it("records failures and clears them on the next desired change", () => {
    const { repositories } = createTestDatabase();
    repositories.syncState.setDesired(key, "203.0.113.7");

    repositories.syncState.markFailed(key, "HTTP 503");
    expect(repositories.syncState.find(key)).toMatchObject({
      status: "failed",
      lastError: "HTTP 503",
    });
    expect(repositories.syncState.listByStatus("failed")).toHaveLength(1);

    repositories.syncState.setDesired(key, "203.0.113.9");
    expect(repositories.syncState.find(key)).toMatchObject({ status: "pending", lastError: null });
  });

  it("keeps a failure when the same desired value is set again", () => {
    const { repositories, clock } = createTestDatabase();
    repositories.syncState.setDesired(key, "203.0.113.7");
    repositories.syncState.markFailed(key, "HTTP 422");
    clock.advance(3_600_000);

    repositories.syncState.setDesired(key, "203.0.113.7");

    expect(repositories.syncState.find(key)).toMatchObject({
      status: "failed",
      lastError: "HTTP 422",
      updatedAt: "2026-12-18T09:00:00.000Z",
    });
  });

  it("creates rows from markSynced and markFailed for unknown records", () => {
    const { repositories } = createTestDatabase();
    const other: RecordKey = { ...key, recordType: "AAAA" };

    repositories.syncState.markSynced(key, "203.0.113.7");
    repositories.syncState.markFailed(other, "HTTP 401");

    expect(repositories.syncState.find(key)).toMatchObject({
      status: "synced",
      desiredValue: "203.0.113.7",
    });
    expect(repositories.syncState.find(other)).toMatchObject({
      status: "failed",
      desiredValue: null,
    });
  });

  it("treats a record that should not exist as synced", () => {
    const { repositories } = createTestDatabase();

    repositories.syncState.setDesired(key, null);

    expect(repositories.syncState.find(key)?.status).toBe("synced");
    expect(repositories.syncState.find({ ...key, recordName: "other.example.com" })).toBeNull();
  });

  it("lists records by status, ordered by name and type", () => {
    const { repositories } = createTestDatabase();
    for (const [name, type] of [
      ["b.example.com", "A"],
      ["a.example.com", "AAAA"],
      ["a.example.com", "A"],
    ] as const) {
      repositories.syncState.setDesired(
        { provider: "hetzner", recordName: name, recordType: type },
        "x",
      );
    }

    expect(
      repositories.syncState.listByStatus("pending").map((s) => `${s.recordName} ${s.recordType}`),
    ).toEqual(["a.example.com A", "a.example.com AAAA", "b.example.com A"]);
  });
});
