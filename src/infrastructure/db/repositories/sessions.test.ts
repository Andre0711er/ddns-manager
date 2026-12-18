import { describe, expect, it } from "vitest";
import { createTestDatabase } from "../../../../test/helpers/database.js";

function setup() {
  const test = createTestDatabase();
  const user = test.repositories.users.create({
    username: "admin",
    email: null,
    passwordHash: "$argon2id$x",
    role: "admin",
    mustChangePassword: false,
  });
  const session = (idHash: string, expiresAt = "2026-12-18T21:00:00.000Z", userId = user.id) =>
    test.repositories.sessions.create({
      idHash,
      userId,
      csrfToken: `csrf-${idHash}`,
      expiresAt,
      ip: "9.9.9.9",
      userAgent: "Firefox",
    });
  return { ...test, user, session };
}

describe("SqliteSessionRepository", () => {
  it("creates, finds, touches and deletes sessions", () => {
    const { repositories, clock, user, session } = setup();
    const created = session("a");

    expect(created).toEqual({
      idHash: "a",
      userId: user.id,
      csrfToken: "csrf-a",
      createdAt: "2026-12-18T09:00:00.000Z",
      lastSeenAt: "2026-12-18T09:00:00.000Z",
      expiresAt: "2026-12-18T21:00:00.000Z",
      ip: "9.9.9.9",
      userAgent: "Firefox",
    });
    expect(repositories.sessions.findByIdHash("missing")).toBeNull();

    clock.advance(60_000);
    repositories.sessions.touch("a");
    expect(repositories.sessions.findByIdHash("a")?.lastSeenAt).toBe("2026-12-18T09:01:00.000Z");

    expect(repositories.sessions.delete("a")).toBe(true);
    expect(repositories.sessions.delete("a")).toBe(false);
  });

  it("lists and ends the sessions of a user, optionally keeping one", () => {
    const { repositories, clock, user, session } = setup();
    const other = repositories.users.create({
      username: "other",
      email: null,
      passwordHash: "$x",
      role: "user",
      mustChangePassword: false,
    });
    session("a");
    clock.advance(1000);
    session("b");
    session("c", undefined, other.id);

    expect(repositories.sessions.listByUser(user.id).map((s) => s.idHash)).toEqual(["b", "a"]);
    expect(repositories.sessions.deleteByUser(user.id, "b")).toBe(1);
    expect(repositories.sessions.listByUser(user.id).map((s) => s.idHash)).toEqual(["b"]);
    expect(repositories.sessions.deleteByUser(user.id)).toBe(1);
    expect(repositories.sessions.listByUser(other.id)).toHaveLength(1);
  });

  it("removes sessions past their end or idle for too long", () => {
    const { repositories, clock, session } = setup();
    session("ended", "2026-12-18T09:30:00.000Z");
    session("idle");
    clock.advance(60 * 60_000);
    session("active");

    expect(repositories.sessions.deleteExpired("2026-12-18T09:30:00.000Z")).toBe(2);
    expect(repositories.sessions.findByIdHash("active")).not.toBeNull();
  });
});
