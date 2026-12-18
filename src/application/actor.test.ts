import { describe, expect, it } from "vitest";
import { createTestDatabase } from "../../test/helpers/database.js";
import { audit, diffFields, isAdmin, requireAdmin, SYSTEM, type UserActor } from "./actor.js";
import { ForbiddenError } from "./errors.js";

const user = (role: "admin" | "user"): UserActor => ({
  kind: "user",
  userId: 1,
  username: "someone",
  role,
  ip: "9.9.9.9",
});

describe("requireAdmin", () => {
  it("lets administrators and the system through", () => {
    expect(isAdmin(SYSTEM)).toBe(true);
    expect(isAdmin(user("admin"))).toBe(true);
    expect(() => requireAdmin(user("admin"))).not.toThrow();
    expect(() => requireAdmin(SYSTEM)).not.toThrow();
  });

  it("stops other users", () => {
    expect(isAdmin(user("user"))).toBe(false);
    expect(() => requireAdmin(user("user"))).toThrow(
      new ForbiddenError("you are not allowed to do this"),
    );
  });
});

describe("diffFields", () => {
  it("lists only the changed fields", () => {
    expect(
      diffFields({ a: 1, b: "x", c: null }, { a: 2, b: "x", c: "set" }, ["a", "b", "c"]),
    ).toEqual({ a: { old: 1, new: 2 }, c: { old: null, new: "set" } });
  });

  it("returns null without changes and maps undefined to null", () => {
    expect(diffFields({ a: 1 }, { a: 1 }, ["a"])).toBeNull();
    expect(diffFields<{ a?: number }>({}, { a: 1 }, ["a"])).toEqual({ a: { old: null, new: 1 } });
  });
});

describe("audit", () => {
  it("records the user and address of a user actor, nothing for the system", () => {
    const { repositories } = createTestDatabase();
    const admin = repositories.users.create({
      username: "admin",
      email: null,
      passwordHash: "$x",
      role: "admin",
      mustChangePassword: false,
    });

    audit(
      repositories.auditLog,
      { ...user("admin"), userId: admin.id },
      "user.updated",
      "user",
      7,
      {
        role: { old: "user", new: "admin" },
      },
    );
    audit(repositories.auditLog, SYSTEM, "user.created", "user", null);

    expect(repositories.auditLog.list({ limit: 10 })).toEqual([
      expect.objectContaining({ userId: null, ip: null, entityId: null, diff: null }),
      expect.objectContaining({
        userId: admin.id,
        ip: "9.9.9.9",
        action: "user.updated",
        entityId: "7",
        diff: { role: { old: "user", new: "admin" } },
      }),
    ]);
  });
});
