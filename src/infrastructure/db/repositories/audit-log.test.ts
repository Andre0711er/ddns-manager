import { describe, expect, it } from "vitest";
import { createTestDatabase } from "../../../../test/helpers/database.js";

describe("SqliteAuditLogRepository", () => {
  it("stores entries with their diff and lists them newest first", () => {
    const { repositories, clock } = createTestDatabase();
    const user = repositories.users.create({
      username: "admin",
      email: null,
      passwordHash: "$x",
      role: "admin",
      mustChangePassword: false,
    });

    const first = repositories.auditLog.append({
      userId: user.id,
      username: "admin",
      action: "user.updated",
      entity: "user",
      entityId: "7",
      diff: { role: { old: "user", new: "admin" } },
      ip: "9.9.9.9",
    });
    clock.advance(1000);
    const second = repositories.auditLog.append({
      userId: null,
      username: null,
      action: "user.created",
      entity: "user",
      entityId: null,
      diff: null,
      ip: null,
    });

    expect(first).toEqual({
      id: 1,
      userId: user.id,
      username: "admin",
      action: "user.updated",
      entity: "user",
      entityId: "7",
      diff: { role: { old: "user", new: "admin" } },
      at: "2026-12-18T09:00:00.000Z",
      ip: "9.9.9.9",
    });
    expect(repositories.auditLog.list({ limit: 10 })).toEqual([second, first]);
    expect(repositories.auditLog.list({ limit: 1, offset: 1 })).toEqual([first]);
  });

  it("finds the newest entry with given actions for an entity", () => {
    const { repositories } = createTestDatabase();
    const add = (action: string, entityId: string) =>
      repositories.auditLog.append({
        userId: null,
        username: null,
        action,
        entity: "host",
        entityId,
        diff: { n: action },
        ip: null,
      });
    add("host.created", "1");
    const regenerated = add("host.secret_regenerated", "1");
    add("host.updated", "1");
    add("host.secret_regenerated", "2");

    const latest = (entityId: string) =>
      repositories.auditLog.latest("host", entityId, ["host.created", "host.secret_regenerated"]);
    expect(latest("1")).toEqual(regenerated);
    expect(latest("3")).toBeNull();
  });

  it("keeps entries when their user is deleted", () => {
    const { repositories } = createTestDatabase();
    const user = repositories.users.create({
      username: "admin",
      email: null,
      passwordHash: "$x",
      role: "admin",
      mustChangePassword: false,
    });
    repositories.auditLog.append({
      userId: user.id,
      username: "admin",
      action: "auth.login",
      entity: "user",
      entityId: String(user.id),
      diff: null,
      ip: null,
    });

    repositories.users.delete(user.id);

    expect(repositories.auditLog.list({ limit: 1 })[0]).toMatchObject({
      userId: null,
      username: "admin",
    });
  });
});
