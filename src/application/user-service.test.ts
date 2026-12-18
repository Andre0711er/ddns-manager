import { describe, expect, it } from "vitest";
import { createTestDatabase } from "../../test/helpers/database.js";
import { fastHasher } from "../../test/helpers/hasher.js";
import { createTestLogger } from "../../test/helpers/logger.js";
import type { User } from "../domain/entities.js";
import { SYSTEM, type UserActor } from "./actor.js";
import { DuplicateError, ForbiddenError, NotFoundError, ValidationError } from "./errors.js";
import { UserService } from "./user-service.js";

function setup() {
  const test = createTestDatabase();
  const { logger, entries } = createTestLogger();
  let n = 0;
  const service = new UserService({
    repositories: test.repositories,
    passwordHasher: fastHasher,
    newPassword: () => `Temporary-Password-${++n}`,
    clock: test.clock,
    logger,
  });
  const actorFor = (user: User): UserActor => ({
    kind: "user",
    userId: user.id,
    username: user.username,
    role: user.role,
    ip: "9.9.9.9",
  });
  const make = async (username: string, role: "admin" | "user" = "user") =>
    (await service.create(SYSTEM, { username, role })).user;
  const session = (user: User) =>
    test.repositories.sessions.create({
      idHash: `session-${user.id}`,
      userId: user.id,
      csrfToken: "c",
      expiresAt: "2026-12-19T09:00:00.000Z",
      ip: null,
      userAgent: null,
    });
  const actions = () => test.repositories.auditLog.list({ limit: 50 }).map((e) => e.action);
  return { ...test, service, entries, actorFor, make, session, actions };
}

describe("UserService.create", () => {
  it("creates a user with a temporary password that must be changed", async () => {
    const { service, repositories, entries } = setup();

    const { user, temporaryPassword } = await service.create(SYSTEM, {
      username: " Operator ",
      email: " Ops@Example.com ",
      role: "user",
    });

    expect(temporaryPassword).toBe("Temporary-Password-1");
    expect(user).toMatchObject({
      username: "operator",
      email: "ops@example.com",
      role: "user",
      mustChangePassword: true,
    });
    expect(await fastHasher.verify(user.passwordHash, temporaryPassword)).toBe(true);
    expect(repositories.auditLog.list({ limit: 1 })).toEqual([
      expect.objectContaining({
        action: "user.created",
        userId: null,
        entityId: String(user.id),
        diff: { username: "operator", email: "ops@example.com", role: "user" },
      }),
    ]);
    expect(entries).toContainEqual(expect.objectContaining({ msg: "user created", role: "user" }));
  });

  it.each([
    [
      { username: "x" },
      "the username must have 3 to 64 characters: a–z, 0–9, dot, underscore or hyphen",
    ],
    [{ email: "nope" }, "the email address is not valid"],
    [{ role: "root" }, 'unknown role "root"'],
  ])("rejects %j", async (input, message) => {
    const { service } = setup();

    await expect(
      service.create(SYSTEM, { username: "operator", role: "user", ...input } as never),
    ).rejects.toThrow(new ValidationError(message));
  });

  it("rejects a taken username", async () => {
    const { service, make } = setup();
    await make("operator");

    await expect(service.create(SYSTEM, { username: "OPERATOR", role: "user" })).rejects.toThrow(
      DuplicateError,
    );
  });

  it("is for administrators only", async () => {
    const { service, make, actorFor } = setup();
    const user = await make("operator");

    await expect(
      service.create(actorFor(user), { username: "other", role: "user" }),
    ).rejects.toThrow(ForbiddenError);
    expect(() => service.list(actorFor(user))).toThrow(ForbiddenError);
    expect(() => service.get(actorFor(user), user.id)).toThrow(ForbiddenError);
  });

  it("lists and finds users for administrators", async () => {
    const { service, make, actorFor } = setup();
    const admin = await make("admin", "admin");

    expect(service.list(actorFor(admin)).map((u) => u.username)).toEqual(["admin"]);
    expect(service.get(actorFor(admin), admin.id)).toEqual(admin);
    expect(() => service.get(actorFor(admin), 99)).toThrow(
      new NotFoundError("user 99 does not exist"),
    );
  });
});

describe("UserService.createInitialAdmin", () => {
  it("creates the first administrator only while no user exists", async () => {
    const { service, repositories, entries } = setup();

    const admin = await service.createInitialAdmin(" Admin ", "from the secret file");

    expect(admin).toMatchObject({ username: "admin", role: "admin", mustChangePassword: true });
    expect(await fastHasher.verify(admin?.passwordHash as string, "from the secret file")).toBe(
      true,
    );
    expect(await service.createInitialAdmin("second", "another password")).toBeNull();
    expect(repositories.users.count()).toBe(1);
    expect(repositories.auditLog.list({ limit: 1 })[0]?.diff).toEqual({
      username: "admin",
      role: "admin",
      source: "initial admin",
    });
    expect(entries).toContainEqual(
      expect.objectContaining({ msg: "initial administrator created" }),
    );
  });

  it("does nothing if a user appeared while hashing", async () => {
    const { service, repositories } = setup();
    const hash = fastHasher.hash;
    const racing = new UserService({
      repositories,
      passwordHasher: {
        ...fastHasher,
        hash: async (secret) => {
          await service.create(SYSTEM, { username: "other", role: "admin" });
          return hash(secret);
        },
      },
      newPassword: () => "unused-password",
      clock: { now: () => 0 },
      logger: createTestLogger().logger,
    });

    expect(await racing.createInitialAdmin("admin", "password")).toBeNull();
    expect(repositories.users.list().map((u) => u.username)).toEqual(["other"]);
  });

  it("rejects an invalid username or an empty password", async () => {
    const { service } = setup();

    await expect(service.createInitialAdmin("a", "password")).rejects.toThrow(
      /^initial admin: the username must have/,
    );
    await expect(service.createInitialAdmin("admin", "")).rejects.toThrow(
      "initial admin: the password must not be empty",
    );
  });
});

describe("UserService.update", () => {
  it("changes email and role and records the diff", async () => {
    const { service, make, actorFor, repositories } = setup();
    const admin = await make("admin", "admin");
    const user = await make("operator");

    const updated = service.update(actorFor(admin), user.id, {
      email: "ops@example.com",
      role: "admin",
    });

    expect(updated).toMatchObject({ email: "ops@example.com", role: "admin" });
    expect(repositories.auditLog.list({ limit: 1 })[0]).toMatchObject({
      action: "user.updated",
      userId: admin.id,
      diff: {
        email: { old: null, new: "ops@example.com" },
        role: { old: "user", new: "admin" },
      },
    });
  });

  it("does not record an update that changes nothing", async () => {
    const { service, make, actions } = setup();
    const user = await make("operator");

    service.update(SYSTEM, user.id, { role: "user", disabled: false });

    expect(actions().filter((a) => a === "user.updated")).toEqual([]);
  });

  it("disables and enables users; disabling ends their sessions", async () => {
    const { service, make, session, repositories, clock } = setup();
    const user = await make("operator");
    session(user);
    clock.advance(1000);

    expect(service.update(SYSTEM, user.id, { disabled: true }).disabledAt).toBe(
      "2026-12-18T09:00:01.000Z",
    );
    expect(repositories.sessions.listByUser(user.id)).toEqual([]);
    expect(service.update(SYSTEM, user.id, { disabled: true }).disabledAt).toBe(
      "2026-12-18T09:00:01.000Z",
    );
    expect(service.update(SYSTEM, user.id, { disabled: false }).disabledAt).toBeNull();
  });

  it("keeps at least one active administrator and stops admins from demoting themselves", async () => {
    const { service, make, actorFor } = setup();
    const admin = await make("admin", "admin");

    expect(() => service.update(SYSTEM, admin.id, { role: "user" })).toThrow(
      new ValidationError("the last active administrator cannot be demoted or disabled"),
    );
    expect(() => service.update(SYSTEM, admin.id, { disabled: true })).toThrow(ValidationError);

    const second = await make("second", "admin");
    expect(() => service.update(actorFor(admin), admin.id, { role: "user" })).toThrow(
      new ValidationError("you cannot demote or disable yourself"),
    );
    expect(
      service.update(actorFor(admin), second.id, { disabled: true }).disabledAt,
    ).not.toBeNull();
    expect(service.update(actorFor(admin), second.id, { role: "user" }).role).toBe("user");
  });

  it("rejects invalid values and unknown users", async () => {
    const { service, make } = setup();
    const user = await make("operator");

    expect(() => service.update(SYSTEM, user.id, { email: "nope" })).toThrow(ValidationError);
    expect(() => service.update(SYSTEM, user.id, { role: "root" as never })).toThrow(
      ValidationError,
    );
    expect(() => service.update(SYSTEM, 99, { role: "user" })).toThrow(NotFoundError);
  });
});

describe("UserService.resetPassword", () => {
  it("sets a temporary password and ends all sessions", async () => {
    const { service, make, session, repositories, actions } = setup();
    const user = await make("operator");
    repositories.users.update(user.id, { mustChangePassword: false });
    session(user);

    const password = await service.resetPassword(SYSTEM, user.id);

    const reset = repositories.users.findById(user.id) as User;
    expect(reset.mustChangePassword).toBe(true);
    expect(await fastHasher.verify(reset.passwordHash, password)).toBe(true);
    expect(repositories.sessions.listByUser(user.id)).toEqual([]);
    expect(actions()).toContain("user.password_reset");
    await expect(service.resetPassword(SYSTEM, 99)).rejects.toThrow(NotFoundError);
  });
});

describe("UserService.delete", () => {
  it("deletes users and records it", async () => {
    const { service, make, repositories, actorFor } = setup();
    const admin = await make("admin", "admin");
    const user = await make("operator");

    service.delete(actorFor(admin), user.id);

    expect(repositories.users.findById(user.id)).toBeNull();
    expect(repositories.auditLog.list({ limit: 1 })[0]).toMatchObject({
      action: "user.deleted",
      diff: { username: "operator" },
    });
    expect(() => service.delete(actorFor(admin), user.id)).toThrow(NotFoundError);
  });

  it("protects the last administrator and the actor's own account", async () => {
    const { service, make, actorFor, repositories } = setup();
    const admin = await make("admin", "admin");

    expect(() => service.delete(SYSTEM, admin.id)).toThrow(
      new ValidationError("the last active administrator cannot be deleted"),
    );
    const second = await make("second", "admin");
    expect(() => service.delete(actorFor(admin), admin.id)).toThrow(
      new ValidationError("you cannot delete yourself"),
    );

    const user = await make("operator");
    repositories.users.update(user.id, { role: "user" });
    expect(() => service.delete({ ...actorFor(user), role: "admin" }, user.id)).toThrow(
      new ValidationError("you cannot delete yourself"),
    );
    service.delete(actorFor(admin), second.id);
    expect(repositories.users.countActiveAdmins()).toBe(1);
  });
});

describe("UserService.auditLog", () => {
  it("pages through the audit log for administrators only", async () => {
    const { service, make, actorFor } = setup();
    const admin = await make("admin", "admin");
    const user = await make("operator");

    expect(service.auditLog(actorFor(admin), { limit: 1, offset: 0 })).toEqual([
      expect.objectContaining({ action: "user.created", entityId: String(user.id) }),
    ]);
    expect(service.auditLog(SYSTEM, { limit: 10, offset: 1 })).toHaveLength(1);
    expect(() => service.auditLog(actorFor(user), { limit: 10, offset: 0 })).toThrow(
      ForbiddenError,
    );
  });
});
