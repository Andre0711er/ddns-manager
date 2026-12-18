import { describe, expect, it } from "vitest";
import { createTestDatabase, seedHost } from "../../../../test/helpers/database.js";
import { DuplicateError, NotFoundError } from "../../../application/errors.js";
import type { NewUser } from "../../../application/ports.js";

const admin: NewUser = {
  username: "admin",
  email: "admin@example.com",
  passwordHash: "$argon2id$admin",
  role: "admin",
  mustChangePassword: true,
};

describe("SqliteUserRepository", () => {
  it("creates, finds, lists and counts users", () => {
    const { repositories } = createTestDatabase();
    const created = repositories.users.create(admin);
    const operator = repositories.users.create({
      ...admin,
      username: "operator",
      email: null,
      role: "user",
      mustChangePassword: false,
    });

    expect(created).toEqual({
      id: 1,
      username: "admin",
      email: "admin@example.com",
      passwordHash: "$argon2id$admin",
      role: "admin",
      mustChangePassword: true,
      disabledAt: null,
      lastLoginAt: null,
      totpSecretEnc: null,
      totpEnabledAt: null,
      totpLastStep: null,
      createdAt: "2026-12-18T09:00:00.000Z",
      updatedAt: "2026-12-18T09:00:00.000Z",
    });
    expect(repositories.users.findById(created.id)).toEqual(created);
    expect(repositories.users.findById(99)).toBeNull();
    expect(repositories.users.findByLogin("ADMIN")).toEqual(created);
    expect(repositories.users.findByLogin(" Admin@Example.com ")).toEqual(created);
    expect(repositories.users.findByLogin("nobody")).toBeNull();
    expect(repositories.users.list()).toEqual([created, operator]);
    expect(repositories.users.count()).toBe(2);
    expect(repositories.users.countActiveAdmins()).toBe(1);
  });

  it("prefers a username match over another user's email", () => {
    const { repositories } = createTestDatabase();
    const byEmail = repositories.users.create({ ...admin, username: "alice", email: "bob" });
    const byName = repositories.users.create({ ...admin, username: "bob", email: null });

    expect(repositories.users.findByLogin("bob")).toEqual(byName);
    expect(byEmail.email).toBe("bob");
  });

  it("rejects taken usernames and emails, case-insensitively", () => {
    const { repositories } = createTestDatabase();
    const user = repositories.users.create(admin);
    const other = repositories.users.create({ ...admin, username: "other", email: null });

    expect(() => repositories.users.create({ ...admin, email: null, username: "ADMIN" })).toThrow(
      new DuplicateError("the username or email address is already taken"),
    );
    expect(() =>
      repositories.users.create({ ...admin, username: "third", email: "ADMIN@example.com" }),
    ).toThrow(DuplicateError);
    expect(() => repositories.users.update(other.id, { email: user.email })).toThrow(
      DuplicateError,
    );
  });

  it("updates the given fields and keeps the others", () => {
    const { repositories, clock } = createTestDatabase();
    const user = repositories.users.create(admin);
    clock.advance(1000);

    const updated = repositories.users.update(user.id, {
      role: "user",
      mustChangePassword: false,
      disabledAt: "2026-12-18T09:00:01.000Z",
      lastLoginAt: "2026-12-18T08:00:00.000Z",
    });
    expect(updated).toEqual({
      ...user,
      role: "user",
      mustChangePassword: false,
      disabledAt: "2026-12-18T09:00:01.000Z",
      lastLoginAt: "2026-12-18T08:00:00.000Z",
      updatedAt: "2026-12-18T09:00:01.000Z",
    });
    expect(repositories.users.countActiveAdmins()).toBe(0);

    expect(
      repositories.users.update(user.id, { email: null, disabledAt: null, passwordHash: "$new" }),
    ).toMatchObject({ email: null, disabledAt: null, passwordHash: "$new", role: "user" });
    expect(() => repositories.users.update(99, { role: "admin" })).toThrow(NotFoundError);
  });

  it("deletes users with their sessions and keeps their hosts", () => {
    const { repositories } = createTestDatabase();
    const user = repositories.users.create(admin);
    const host = seedHost(repositories, { ownerUserId: user.id });
    repositories.sessions.create({
      idHash: "h",
      userId: user.id,
      csrfToken: "c",
      expiresAt: "2026-12-19T09:00:00.000Z",
      ip: null,
      userAgent: null,
    });

    expect(repositories.users.delete(user.id)).toBe(true);
    expect(repositories.users.delete(user.id)).toBe(false);
    expect(repositories.sessions.findByIdHash("h")).toBeNull();
    expect(repositories.hosts.findById(host.id)?.ownerUserId).toBeNull();
  });
});
