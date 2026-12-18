import { describe, expect, it, vi } from "vitest";
import { createTestDatabase, ip } from "../../test/helpers/database.js";
import { fastHasher } from "../../test/helpers/hasher.js";
import { createTestLogger } from "../../test/helpers/logger.js";
import { tokenService } from "../infrastructure/crypto/tokens.js";
import { SYSTEM } from "./actor.js";
import {
  type Authenticated,
  AuthService,
  actorOf,
  type LoginLimits,
  SECOND_FACTOR_ATTEMPTS,
  SECOND_FACTOR_TTL_MS,
  TOUCH_INTERVAL_MS,
} from "./auth-service.js";
import { ValidationError } from "./errors.js";
import type { SecondFactor } from "./two-factor-service.js";
import { GATE_RETRY_AFTER_MS } from "./verification-gate.js";

const PASSWORD = "correct horse battery staple";
const MINUTE = 60_000;

async function setup(limits: Partial<LoginLimits> = {}) {
  const test = createTestDatabase();
  const { logger, entries } = createTestLogger();
  const hasher = { ...fastHasher, verifyDummy: vi.fn(fastHasher.verifyDummy) };
  const auth = new AuthService({
    repositories: test.repositories,
    passwordHasher: hasher,
    tokens: tokenService,
    clock: test.clock,
    logger,
    sessions: { idleTimeoutMs: 30 * MINUTE, maxAgeMs: 12 * 60 * MINUTE },
    limits,
  });
  const user = test.repositories.users.create({
    username: "admin",
    email: "admin@example.com",
    passwordHash: await fastHasher.hash(PASSWORD),
    role: "admin",
    mustChangePassword: false,
  });
  const login = (login: string, password = PASSWORD, from = "9.9.9.9") =>
    auth.login({ login, password, ip: ip(from), userAgent: "Firefox" });
  const signIn = async (): Promise<Authenticated & { token: string }> => {
    const result = await login("admin");
    if (!result.ok) throw new Error("login failed");
    return { user: result.user, session: result.session, token: result.token };
  };
  return { ...test, auth, user, login, signIn, entries, hasher };
}

describe("AuthService.login", () => {
  it("opens a session for the username or email and records the login", async () => {
    const { login, repositories, user, entries } = await setup();

    const result = await login("Admin@Example.com");

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.token).toMatch(/^[\w-]{43}$/);
    expect(result.session).toMatchObject({
      idHash: tokenService.hash(result.token),
      userId: user.id,
      createdAt: "2026-12-18T09:00:00.000Z",
      expiresAt: "2026-12-18T21:00:00.000Z",
      ip: "9.9.9.9",
      userAgent: "Firefox",
    });
    expect(result.session.csrfToken).toMatch(/^[\w-]{43}$/);
    expect(result.user.lastLoginAt).toBe("2026-12-18T09:00:00.000Z");
    expect(repositories.auditLog.list({ limit: 1 })).toEqual([
      expect.objectContaining({ action: "auth.login", userId: user.id, ip: "9.9.9.9" }),
    ]);
    expect(entries).toContainEqual(expect.objectContaining({ msg: "login", userId: user.id }));
  });

  it("starts a new session on every login", async () => {
    const { login } = await setup();
    const first = await login("admin");
    const second = await login("admin");

    expect(first.ok && second.ok && first.token !== second.token).toBe(true);
  });

  it("fails the same way for a wrong password, an unknown and a disabled user", async () => {
    const { login, repositories, user, hasher, entries } = await setup();

    expect(await login("admin", "wrong password!")).toEqual({ ok: false, reason: "invalid" });
    expect(await login("nobody")).toEqual({ ok: false, reason: "invalid" });
    expect(await login("   ")).toEqual({ ok: false, reason: "invalid" });
    repositories.users.update(user.id, { disabledAt: "2026-12-18T08:00:00.000Z" });
    expect(await login("admin")).toEqual({ ok: false, reason: "invalid" });

    expect(hasher.verifyDummy).toHaveBeenCalledTimes(3);
    expect(entries.filter((e) => e.msg === "login failed")).toHaveLength(4);
    expect(repositories.sessions.listByUser(user.id)).toEqual([]);
  });

  it("checks one password per address at a time and refuses parallel attempts", async () => {
    const { login } = await setup();

    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => login("admin", `wrong ${i}`, "9.9.9.9")),
    );

    expect(results.filter((r) => !r.ok && r.reason === "invalid")).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.reason === "rate_limited")).toHaveLength(19);
    expect(results.find((r) => !r.ok && r.reason === "rate_limited")).toEqual({
      ok: false,
      reason: "rate_limited",
      retryAfterMs: GATE_RETRY_AFTER_MS,
    });
    // The refused attempts did not count: the owner can still sign in from there.
    expect((await login("admin", PASSWORD, "9.9.9.9")).ok).toBe(true);
  });

  it("limits failed logins per address and per account", async () => {
    const { login, clock, entries } = await setup({
      addressFailures: { limit: 2, windowMs: 15 * MINUTE },
      accountFailures: { limit: 3, windowMs: 15 * MINUTE },
    });

    await login("admin", "wrong 1", "9.9.9.9");
    await login("admin", "wrong 2", "9.9.9.9");
    expect(await login("admin", PASSWORD, "9.9.9.9")).toEqual({
      ok: false,
      reason: "rate_limited",
      retryAfterMs: 15 * MINUTE,
    });

    await login("admin", "wrong 3", "1.1.1.1");
    expect(await login("ADMIN", PASSWORD, "1.0.0.1")).toMatchObject({ reason: "rate_limited" });
    await login("admin", PASSWORD, "1.0.0.1");
    expect(entries.filter((e) => e.msg === "login rate limit reached")).toHaveLength(2);

    clock.advance(15 * MINUTE);
    expect((await login("admin", PASSWORD, "9.9.9.9")).ok).toBe(true);
  });

  it("keeps the owner's known addresses usable while the account is under attack", async () => {
    const { login } = await setup({ accountFailures: { limit: 3, windowMs: 15 * MINUTE } });
    expect((await login("admin", PASSWORD, "9.9.9.9")).ok).toBe(true);

    for (const attacker of ["1.1.1.1", "1.0.0.1", "149.112.112.112"]) {
      await login("admin", "guess", attacker);
    }

    expect((await login("admin", PASSWORD, "9.9.9.9")).ok).toBe(true);
    expect(await login("admin", PASSWORD, "8.8.8.8")).toMatchObject({ reason: "rate_limited" });
    expect(await login("admin@example.com", PASSWORD, "8.8.4.4")).toMatchObject({
      reason: "rate_limited",
    });
  });

  it("counts username and email of one account together", async () => {
    const { login } = await setup({ accountFailures: { limit: 2, windowMs: 15 * MINUTE } });

    await login("admin", "guess", "1.1.1.1");
    await login("ADMIN@example.com", "guess", "1.0.0.1");

    expect(await login("admin", PASSWORD, "8.8.8.8")).toMatchObject({ reason: "rate_limited" });
  });

  it("remembers a bounded number of addresses per account", async () => {
    const { login } = await setup({ accountFailures: { limit: 1, windowMs: 15 * MINUTE } });
    expect((await login("admin", PASSWORD, "10.0.0.0")).ok).toBe(true);
    for (let i = 1; i <= 16; i++) {
      expect((await login("admin", PASSWORD, `10.0.0.${i}`)).ok).toBe(true);
    }
    expect((await login("admin", PASSWORD, "10.0.0.16")).ok).toBe(true);

    await login("admin", "guess", "1.1.1.1");

    expect(await login("admin", PASSWORD, "10.0.0.0")).toMatchObject({ reason: "rate_limited" });
    expect((await login("admin", PASSWORD, "10.0.0.1")).ok).toBe(true);
  });

  it("works without a client address", async () => {
    const { auth } = await setup();

    const result = await auth.login({
      login: "admin",
      password: PASSWORD,
      ip: null,
      userAgent: null,
    });

    expect(result.ok && result.session.ip === null).toBe(true);
  });

  it("logs failures and limits without a client address", async () => {
    const { auth, entries } = await setup({ addressFailures: { limit: 1, windowMs: MINUTE } });
    const attempt = { login: "admin", password: "wrong", ip: null, userAgent: null };

    await auth.login(attempt);
    expect(await auth.login(attempt)).toMatchObject({ reason: "rate_limited" });

    expect(entries).toContainEqual(expect.objectContaining({ msg: "login failed", ip: null }));
    expect(entries).toContainEqual(
      expect.objectContaining({ msg: "login rate limit reached", ip: null }),
    );
  });
});

describe("AuthService.authenticate", () => {
  it("finds the session of a token and keeps it alive at most once a minute", async () => {
    const { auth, signIn, clock, repositories } = await setup();
    const { token, session } = await signIn();

    expect(auth.authenticate(token)).toMatchObject({ session: { idHash: session.idHash } });
    clock.advance(TOUCH_INTERVAL_MS - 1);
    auth.authenticate(token);
    expect(repositories.sessions.findByIdHash(session.idHash)?.lastSeenAt).toBe(session.lastSeenAt);
    clock.advance(1);
    auth.authenticate(token);
    expect(repositories.sessions.findByIdHash(session.idHash)?.lastSeenAt).toBe(
      "2026-12-18T09:01:00.000Z",
    );
  });

  it("returns null for missing or unknown tokens", async () => {
    const { auth } = await setup();

    expect(auth.authenticate(undefined)).toBeNull();
    expect(auth.authenticate("")).toBeNull();
    expect(auth.authenticate("unknown")).toBeNull();
  });

  it("ends idle sessions", async () => {
    const { auth, signIn, clock, repositories } = await setup();
    const { token, session } = await signIn();

    clock.advance(30 * MINUTE);
    expect(auth.authenticate(token)).not.toBeNull();
    clock.advance(30 * MINUTE + 1);
    expect(auth.authenticate(token)).toBeNull();
    expect(repositories.sessions.findByIdHash(session.idHash)).toBeNull();
  });

  it("ends sessions at their absolute end, however active", async () => {
    const { auth, signIn, clock } = await setup();
    const { token } = await signIn();

    for (let i = 0; i < 30; i++) {
      clock.advance(29 * MINUTE);
      if (auth.authenticate(token) === null) break;
    }

    expect(clock.now()).toBe(Date.parse("2026-12-18T21:05:00.000Z"));
    expect(auth.authenticate(token)).toBeNull();
  });

  it("ends the sessions of disabled and deleted users", async () => {
    const { auth, signIn, repositories, user } = await setup();
    const first = await signIn();
    repositories.users.update(user.id, { disabledAt: "2026-12-18T09:00:00.000Z" });
    expect(auth.authenticate(first.token)).toBeNull();

    repositories.users.update(user.id, { disabledAt: null });
    const second = await signIn();
    repositories.users.delete(user.id);
    expect(auth.authenticate(second.token)).toBeNull();
  });
});

describe("AuthService.logout and sessions", () => {
  it("ends the session and records it", async () => {
    const { auth, signIn, repositories } = await setup();
    const signedIn = await signIn();

    auth.logout(signedIn.token, actorOf(signedIn, ip("9.9.9.9")));
    auth.logout(signedIn.token, SYSTEM);
    auth.logout(undefined, SYSTEM);
    auth.logout("", SYSTEM);

    expect(auth.authenticate(signedIn.token)).toBeNull();
    expect(repositories.auditLog.list({ limit: 1 })[0]).toMatchObject({ action: "auth.logout" });
  });

  it("lists and revokes only the user's own sessions", async () => {
    const { auth, signIn, repositories, user } = await setup();
    const first = await signIn();
    const second = await signIn();
    const stranger = repositories.users.create({
      username: "stranger",
      email: null,
      passwordHash: "$x",
      role: "user",
      mustChangePassword: false,
    });
    const foreign = repositories.sessions.create({
      idHash: "foreign",
      userId: stranger.id,
      csrfToken: "c",
      expiresAt: "2026-12-19T00:00:00.000Z",
      ip: null,
      userAgent: null,
    });

    expect(auth.sessionsOf(first).map((s) => s.userId)).toEqual([user.id, user.id]);
    expect(auth.revokeSession(first, foreign.idHash, null)).toBe(false);
    expect(auth.revokeSession(first, "missing", null)).toBe(false);
    expect(auth.revokeSession(first, second.session.idHash, null)).toBe(true);
    expect(auth.authenticate(second.token)).toBeNull();
    expect(repositories.auditLog.list({ limit: 1 })[0]).toMatchObject({
      action: "auth.session_revoked",
    });
  });

  it("purges sessions that have ended", async () => {
    const { auth, signIn, clock } = await setup();
    await signIn();
    clock.advance(10 * MINUTE);
    await signIn();
    clock.advance(25 * MINUTE);

    expect(auth.purgeExpiredSessions()).toBe(1);
  });
});

describe("AuthService.changePassword", () => {
  it("sets the new password, clears a forced change and ends other sessions", async () => {
    const { auth, signIn, repositories, user, login } = await setup();
    repositories.users.update(user.id, { mustChangePassword: true });
    const other = await signIn();
    const current = await signIn();

    await auth.changePassword(current, PASSWORD, "a much better passphrase", ip("9.9.9.9"));

    expect(repositories.users.findById(user.id)?.mustChangePassword).toBe(false);
    expect(auth.authenticate(other.token)).toBeNull();
    expect(auth.authenticate(current.token)).not.toBeNull();
    expect((await login("admin", "a much better passphrase")).ok).toBe(true);
    expect((await login("admin", PASSWORD)).ok).toBe(false);
    expect(repositories.auditLog.list({ limit: 10 }).map((e) => e.action)).toContain(
      "user.password_changed",
    );
  });

  it.each([
    ["wrong current password", "nope", "a much better passphrase", "the current password is wrong"],
    ["the same password", PASSWORD, PASSWORD, "the new password must differ from the current one"],
    ["a short password", PASSWORD, "short", "the password must have at least 12 characters"],
  ])("rejects %s", async (_, current, next, message) => {
    const { auth, signIn } = await setup();
    const signedIn = await signIn();

    await expect(auth.changePassword(signedIn, current, next, null)).rejects.toThrow(
      new ValidationError(message),
    );
  });

  it("limits wrong current passwords", async () => {
    const { auth, signIn } = await setup({ accountFailures: { limit: 2, windowMs: 15 * MINUTE } });
    const signedIn = await signIn();

    for (const attempt of ["one", "two"]) {
      await expect(
        auth.changePassword(signedIn, attempt, "a much better passphrase", null),
      ).rejects.toThrow("the current password is wrong");
    }
    await expect(
      auth.changePassword(signedIn, PASSWORD, "a much better passphrase", null),
    ).rejects.toThrow("too many attempts, try again later");
  });

  it("checks one current password at a time per account", async () => {
    const { auth, signIn } = await setup();
    const signedIn = await signIn();

    const results = await Promise.allSettled(
      ["one", "two", "three"].map((attempt) =>
        auth.changePassword(signedIn, attempt, "a much better passphrase", null),
      ),
    );

    expect(
      results.map((r) => (r.status === "rejected" ? (r.reason as Error).message : "ok")),
    ).toEqual([
      "the current password is wrong",
      "too many attempts, try again later",
      "too many attempts, try again later",
    ]);
  });
});

describe("actorOf", () => {
  it("builds the actor of a signed-in user", async () => {
    const { signIn, user } = await setup();
    const signedIn = await signIn();

    expect(actorOf(signedIn, ip("2606:4700:4700::1111"))).toEqual({
      kind: "user",
      userId: user.id,
      username: "admin",
      role: "admin",
      ip: "2606:4700:4700::1111",
    });
    expect(actorOf(signedIn, null).ip).toBeNull();
  });
});

describe("AuthService with a second factor", () => {
  /** A second factor that accepts "123456" (TOTP) and "recover-me" (recovery code). */
  async function setupWithSecondFactor(
    options: { maxChallenges?: number; limits?: Partial<LoginLimits> } = {},
  ) {
    const test = createTestDatabase();
    const { logger } = createTestLogger();
    const enabled = new Set<number>();
    const secondFactor: SecondFactor = {
      isEnabled: (user) => enabled.has(user.id),
      verifyLogin: async (_user, code) =>
        code === "123456" ? "totp" : code === "recover-me" ? "recovery" : null,
    };
    const auth = new AuthService({
      repositories: test.repositories,
      passwordHasher: fastHasher,
      tokens: tokenService,
      clock: test.clock,
      logger,
      sessions: { idleTimeoutMs: 30 * MINUTE, maxAgeMs: 12 * 60 * MINUTE },
      secondFactor,
      ...(options.maxChallenges === undefined ? {} : { maxChallenges: options.maxChallenges }),
      ...(options.limits === undefined ? {} : { limits: options.limits }),
    });
    const user = test.repositories.users.create({
      username: "admin",
      email: null,
      passwordHash: await fastHasher.hash(PASSWORD),
      role: "admin",
      mustChangePassword: false,
    });
    enabled.add(user.id);
    const challenge = async () => {
      const result = await auth.login({
        login: "admin",
        password: PASSWORD,
        ip: ip("9.9.9.9"),
        userAgent: "Firefox",
      });
      if (result.ok || result.reason !== "second_factor") throw new Error("expected a challenge");
      return result.challenge;
    };
    const complete = (token: string | undefined, code: string) =>
      auth.completeSecondFactor({
        challenge: token,
        code,
        ip: ip("9.9.9.9"),
        userAgent: "Firefox",
      });
    return { ...test, auth, user, enabled, challenge, complete };
  }

  it("asks for a code after the password and opens the session with it", async () => {
    const { challenge, complete, repositories, user } = await setupWithSecondFactor();
    const token = await challenge();
    expect(repositories.sessions.listByUser(user.id)).toEqual([]);

    const result = await complete(token, "123456");

    expect(result).toMatchObject({ ok: true, user: { id: user.id } });
    expect(repositories.auditLog.list({ limit: 1 })[0]).toMatchObject({
      action: "auth.login",
      diff: { secondFactor: "totp" },
    });
    expect(await complete(token, "123456")).toEqual({ ok: false, reason: "expired" });
  });

  it("accepts a recovery code and needs no code when two-factor sign-in is off", async () => {
    const { challenge, complete, auth, enabled, user } = await setupWithSecondFactor();
    expect((await complete(await challenge(), "recover-me")).ok).toBe(true);

    enabled.delete(user.id);
    expect(
      (await auth.login({ login: "admin", password: PASSWORD, ip: null, userAgent: null })).ok,
    ).toBe(true);
  });

  it("allows a few wrong codes, then the challenge ends", async () => {
    const { challenge, complete } = await setupWithSecondFactor();
    const token = await challenge();

    for (let i = 1; i < SECOND_FACTOR_ATTEMPTS; i++) {
      expect(await complete(token, "000000")).toEqual({ ok: false, reason: "invalid_code" });
    }
    expect(await complete(token, "000000")).toEqual({ ok: false, reason: "expired" });
    expect(await complete(token, "123456")).toEqual({ ok: false, reason: "expired" });
  });

  it("logs a wrong code without a client address", async () => {
    const { challenge, auth } = await setupWithSecondFactor();
    const token = await challenge();

    expect(
      await auth.completeSecondFactor({ challenge: token, code: "x", ip: null, userAgent: null }),
    ).toEqual({ ok: false, reason: "invalid_code" });
  });

  it("ends the challenge after its time, for unknown tokens and for disabled users", async () => {
    const { challenge, complete, clock, repositories, user } = await setupWithSecondFactor();
    const late = await challenge();
    clock.advance(SECOND_FACTOR_TTL_MS);
    expect(await complete(late, "123456")).toEqual({ ok: false, reason: "expired" });
    expect(await complete(undefined, "123456")).toEqual({ ok: false, reason: "expired" });
    expect(await complete("made-up", "123456")).toEqual({ ok: false, reason: "expired" });

    const token = await challenge();
    repositories.users.update(user.id, { disabledAt: "2026-12-18T09:00:00.000Z" });
    expect(await complete(token, "123456")).toEqual({ ok: false, reason: "expired" });
  });

  it("counts wrong codes against the account limit", async () => {
    const { challenge, complete } = await setupWithSecondFactor({
      limits: { accountFailures: { limit: 2, windowMs: 15 * MINUTE } },
    });
    const first = await challenge();
    await complete(first, "000000");
    await complete(first, "000001");

    expect(await complete(first, "123456")).toEqual({
      ok: false,
      reason: "rate_limited",
      retryAfterMs: 15 * MINUTE,
    });
  });

  it("keeps only a bounded number of pending challenges", async () => {
    const { challenge, complete } = await setupWithSecondFactor({ maxChallenges: 2 });
    const first = await challenge();
    const second = await challenge();
    const third = await challenge();

    expect(await complete(first, "123456")).toEqual({ ok: false, reason: "expired" });
    expect((await complete(third, "123456")).ok).toBe(true);
    expect(second).not.toBe(third);
  });
});
