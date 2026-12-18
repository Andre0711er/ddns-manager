import { describe, expect, it } from "vitest";
import { createTestDatabase } from "../../test/helpers/database.js";
import { fastHasher } from "../../test/helpers/hasher.js";
import { createSecretBox } from "../infrastructure/crypto/secret-box.js";
import {
  base32Decode,
  createRecoveryCodeHasher,
  totpAlgorithm,
  totpCode,
  totpStep,
} from "../infrastructure/crypto/totp.js";
import { SYSTEM, type UserActor } from "./actor.js";
import type { Authenticated } from "./auth-service.js";
import { ForbiddenError, NotFoundError, ValidationError } from "./errors.js";
import { RECOVERY_CODE_COUNT, TwoFactorService } from "./two-factor-service.js";

const PASSWORD = "correct horse battery staple";

async function setup({ withAppSecret = true } = {}) {
  const test = createTestDatabase();
  const box = createSecretBox("k".repeat(32));
  const service = new TwoFactorService({
    repositories: test.repositories,
    secretBox: withAppSecret ? box : null,
    totp: totpAlgorithm,
    hashRecoveryCode: withAppSecret ? createRecoveryCodeHasher("k".repeat(32)) : null,
    passwordHasher: fastHasher,
    clock: test.clock,
    codeFailures: { limit: 3, windowMs: 60_000 },
  });
  const make = async (username: string, role: "admin" | "user" = "user") =>
    test.repositories.users.create({
      username,
      email: null,
      passwordHash: await fastHasher.hash(PASSWORD),
      role,
      mustChangePassword: false,
    });
  const user = await make("alice");
  const session = (userId = user.id, idHash = `session-${userId}`) =>
    test.repositories.sessions.create({
      idHash,
      userId,
      csrfToken: "csrf",
      expiresAt: "2099-01-01T00:00:00.000Z",
      ip: null,
      userAgent: null,
    });
  /** Fresh from the database, as a request would see it. */
  const signedIn = (): Authenticated => ({
    user: test.repositories.users.findById(user.id) as NonNullable<
      ReturnType<typeof test.repositories.users.findById>
    >,
    session: test.repositories.sessions.findByIdHash(`session-${user.id}`) ?? session(),
  });
  const codeFor = (secret: string, offsetSteps = 0) =>
    totpCode(base32Decode(secret) as Buffer, totpStep(test.clock.now()) + offsetSteps);
  const fresh = () =>
    test.repositories.users.findById(user.id) as NonNullable<
      ReturnType<typeof test.repositories.users.findById>
    >;
  /** Turns two-factor sign-in on and returns the secret and the recovery codes. */
  const enable = async () => {
    const { secret } = service.beginSetup(signedIn());
    const codes = await service.confirmSetup(signedIn(), PASSWORD, codeFor(secret), null);
    return { secret, codes };
  };
  return { ...test, service, user, make, session, signedIn, codeFor, fresh, enable, box };
}

describe("TwoFactorService setup", () => {
  it("turns on after a confirmed code and returns recovery codes once", async () => {
    const { service, signedIn, codeFor, fresh, repositories, session } = await setup();
    const other = session(undefined, "other-session");
    expect(service.status(fresh())).toEqual({
      available: true,
      enabled: false,
      pending: false,
      unusedRecoveryCodes: 0,
    });

    const setupInfo = service.beginSetup(signedIn());
    expect(setupInfo.uri).toBe(
      `otpauth://totp/ddns-manager:alice?secret=${setupInfo.secret}&issuer=ddns-manager&algorithm=SHA1&digits=6&period=30`,
    );
    expect(fresh().totpSecretEnc).not.toContain(setupInfo.secret);
    expect(service.status(fresh())).toMatchObject({ enabled: false, pending: true });
    expect(service.pendingSetup(fresh())).toEqual(setupInfo);

    const codes = await service.confirmSetup(signedIn(), PASSWORD, codeFor(setupInfo.secret), null);

    expect(codes).toHaveLength(RECOVERY_CODE_COUNT);
    expect(service.status(fresh())).toEqual({
      available: true,
      enabled: true,
      pending: false,
      unusedRecoveryCodes: RECOVERY_CODE_COUNT,
    });
    expect(service.isEnabled(fresh())).toBe(true);
    expect(service.pendingSetup(fresh())).toBeNull();
    expect(repositories.sessions.findByIdHash(other.idHash)).toBeNull();
    expect(repositories.sessions.findByIdHash("session-1")).not.toBeNull();
    expect(repositories.auditLog.list({ limit: 1 })[0]?.action).toBe("user.2fa_enabled");
  });

  it("refuses a wrong code and keeps the setup open", async () => {
    const { service, signedIn, fresh } = await setup();
    service.beginSetup(signedIn());

    await expect(service.confirmSetup(signedIn(), PASSWORD, "000000", null)).rejects.toThrow(
      expect.objectContaining({ field: "code" }),
    );
    expect(service.status(fresh())).toMatchObject({ enabled: false, pending: true });
  });

  it("refuses to confirm without a setup, to set up twice and without DDNS_APP_SECRET", async () => {
    const { service, signedIn, enable } = await setup();
    await expect(service.confirmSetup(signedIn(), PASSWORD, "123456", null)).rejects.toThrow(
      new ValidationError("start the setup first"),
    );
    await enable();
    expect(() => service.beginSetup(signedIn())).toThrow(
      new ValidationError("two-factor sign-in is already on"),
    );
    await expect(service.confirmSetup(signedIn(), PASSWORD, "123456", null)).rejects.toThrow(
      new ValidationError("start the setup first"),
    );

    const without = await setup({ withAppSecret: false });
    expect(without.service.available).toBe(false);
    expect(() => without.service.beginSetup(without.signedIn())).toThrow(
      new ValidationError("two-factor sign-in needs DDNS_APP_SECRET to be set"),
    );
  });

  it("shows no pending setup without the app secret or with a changed one", async () => {
    const test = await setup();
    test.service.beginSetup(test.signedIn());
    const sealed = test.fresh().totpSecretEnc;

    const without = await setup({ withAppSecret: false });
    without.repositories.users.update(without.user.id, { totpSecretEnc: sealed });
    expect(without.service.pendingSetup(without.fresh())).toBeNull();

    test.repositories.users.update(test.user.id, { totpSecretEnc: "v1.broken" });
    expect(test.service.pendingSetup(test.fresh())).toBeNull();
  });
});

describe("TwoFactorService.verifyLogin", () => {
  it("accepts a TOTP code once and a recovery code once", async () => {
    const { service, enable, fresh, codeFor, clock } = await setup();
    const { secret, codes } = await enable();
    clock.advance(30_000);

    expect(await service.verifyLogin(fresh(), codeFor(secret))).toBe("totp");
    expect(await service.verifyLogin(fresh(), codeFor(secret))).toBeNull();
    clock.advance(30_000);
    expect(
      await service.verifyLogin(
        fresh(),
        ` ${codeFor(secret).slice(0, 3)} ${codeFor(secret).slice(3)}`,
      ),
    ).toBe("totp");

    const [first] = codes;
    expect(await service.verifyLogin(fresh(), (first as string).toUpperCase())).toBe("recovery");
    expect(await service.verifyLogin(fresh(), first as string)).toBeNull();
    expect(service.status(fresh()).unusedRecoveryCodes).toBe(RECOVERY_CODE_COUNT - 1);
  });

  it("refuses codes while off, with a broken secret and after too many failures", async () => {
    const { service, fresh, enable, codeFor, repositories, user, clock } = await setup();
    expect(await service.verifyLogin(fresh(), "123456")).toBeNull();

    const { secret } = await enable();
    clock.advance(30_000);
    for (const wrong of ["000000", "abcde-fghjk", "111111"]) {
      expect(await service.verifyLogin(fresh(), wrong)).toBeNull();
    }
    expect(await service.verifyLogin(fresh(), codeFor(secret))).toBeNull();
    clock.advance(60_000);
    expect(await service.verifyLogin(fresh(), codeFor(secret))).toBe("totp");

    repositories.users.update(user.id, { totpSecretEnc: "v1.broken" });
    clock.advance(30_000);
    expect(await service.verifyLogin(fresh(), codeFor(secret))).toBeNull();
  });
});

describe("TwoFactorService turning off and recovery codes", () => {
  it("turns off with the password", async () => {
    const { service, enable, signedIn, fresh, repositories } = await setup();
    await enable();

    await expect(service.disable(signedIn(), "wrong", null)).rejects.toThrow(
      expect.objectContaining({ message: "the password is wrong", field: "password" }),
    );
    await service.disable(signedIn(), PASSWORD, null);

    expect(fresh()).toMatchObject({ totpSecretEnc: null, totpEnabledAt: null, totpLastStep: null });
    expect(service.status(fresh()).unusedRecoveryCodes).toBe(0);
    expect(repositories.auditLog.list({ limit: 1 })[0]?.action).toBe("user.2fa_disabled");
  });

  it("replaces the recovery codes with the password", async () => {
    const { service, enable, signedIn, fresh, repositories } = await setup();
    await expect(service.regenerateRecoveryCodes(signedIn(), PASSWORD, null)).rejects.toThrow(
      new ValidationError("two-factor sign-in is off"),
    );
    const { codes: old } = await enable();
    await service.verifyLogin(fresh(), old[0] as string);

    const codes = await service.regenerateRecoveryCodes(signedIn(), PASSWORD, null);

    expect(codes).toHaveLength(RECOVERY_CODE_COUNT);
    expect(service.status(fresh()).unusedRecoveryCodes).toBe(RECOVERY_CODE_COUNT);
    expect(await service.verifyLogin(fresh(), old[1] as string)).toBeNull();
    expect(repositories.auditLog.list({ limit: 1 })[0]?.action).toBe(
      "user.recovery_codes_regenerated",
    );
  });

  it("limits wrong passwords, so a stolen session cannot guess the password", async () => {
    const { service, enable, signedIn } = await setup();
    await enable();
    for (const wrong of ["one", "two", "three"]) {
      await expect(service.disable(signedIn(), wrong, null)).rejects.toThrow(
        "the password is wrong",
      );
    }

    await expect(service.disable(signedIn(), PASSWORD, null)).rejects.toThrow(
      "too many attempts, try again later",
    );
  });

  it("needs the password to turn it on", async () => {
    const { service, signedIn, codeFor, fresh } = await setup();
    const { secret } = service.beginSetup(signedIn());

    await expect(service.confirmSetup(signedIn(), "wrong", codeFor(secret), null)).rejects.toThrow(
      expect.objectContaining({ message: "the password is wrong", field: "password" }),
    );
    expect(service.isEnabled(fresh())).toBe(false);
  });

  it("refuses parallel password checks", async () => {
    const { service, enable, signedIn } = await setup();
    await enable();

    const results = await Promise.allSettled([
      service.disable(signedIn(), "wrong", null),
      service.disable(signedIn(), PASSWORD, null),
    ]);

    expect(
      results.map((r) => (r.status === "rejected" ? (r.reason as Error).message : "ok")),
    ).toEqual(["the password is wrong", "too many attempts, try again later"]);
  });
});

describe("TwoFactorService.reset", () => {
  it("lets an administrator turn it off for someone else and ends their sessions", async () => {
    const { service, enable, make, fresh, repositories, session, user } = await setup();
    await enable();
    session(user.id, "alice-2");
    const admin = await make("root", "admin");
    const actor: UserActor = {
      kind: "user",
      userId: admin.id,
      username: "root",
      role: "admin",
      ip: null,
    };

    service.reset(actor, user.id);

    expect(fresh()).toMatchObject({ totpSecretEnc: null, totpEnabledAt: null });
    expect(repositories.sessions.listByUser(user.id)).toEqual([]);
    expect(repositories.auditLog.list({ limit: 1 })[0]).toMatchObject({
      action: "user.2fa_reset",
      username: "root",
    });
  });

  it("also clears a setup in progress, and works for the system (CLI)", async () => {
    const { service, signedIn, fresh, user } = await setup();
    service.beginSetup(signedIn());

    service.reset(SYSTEM, user.id);

    expect(fresh().totpSecretEnc).toBeNull();
  });

  it("refuses users, oneself, unknown users and users without it", async () => {
    const { service, user, make } = await setup();
    const admin = await make("root", "admin");
    const asAdmin: UserActor = {
      kind: "user",
      userId: admin.id,
      username: "root",
      role: "admin",
      ip: null,
    };

    expect(() => service.reset({ ...asAdmin, role: "user" }, user.id)).toThrow(ForbiddenError);
    expect(() => service.reset(asAdmin, 999)).toThrow(NotFoundError);
    expect(() => service.reset(asAdmin, admin.id)).toThrow(
      new ValidationError("turn off your own two-factor sign-in on the profile page"),
    );
    expect(() => service.reset(asAdmin, user.id)).toThrow(
      new ValidationError("alice has no two-factor sign-in"),
    );
  });
});
