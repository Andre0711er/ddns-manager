/**
 * Two-factor sign-in with TOTP (authenticator apps) and recovery codes,
 * optional per user. The secret is stored encrypted with the app secret, so
 * DDNS_APP_SECRET is needed, as for webhooks. Recovery codes are stored as
 * hashes and work once each.
 */
import type { User } from "../domain/entities.js";
import type { IpAddress } from "../domain/ip.js";
import { type Actor, audit, requireAdmin } from "./actor.js";
import { type Authenticated, actorOf } from "./auth-service.js";
import { NotFoundError, ValidationError } from "./errors.js";
import type {
  AuditLogRepository,
  Clock,
  PasswordHasher,
  RecoveryCodeRepository,
  SecretBox,
  SessionRepository,
  TotpAlgorithm,
  TransactionRunner,
  UserRepository,
} from "./ports.js";
import { FixedWindowRateLimiter, type RateLimit } from "./rate-limiter.js";
import { VerificationGate } from "./verification-gate.js";

export const TOTP_ISSUER = "ddns-manager";
export const RECOVERY_CODE_COUNT = 10;
/** Wrong codes per user (setup, sign-in, turning off) before codes are refused for a while. */
export const DEFAULT_CODE_FAILURE_LIMIT: RateLimit = { limit: 10, windowMs: 15 * 60_000 };
const SECRET_CONTEXT = "totp";

export interface TwoFactorDependencies {
  readonly repositories: TransactionRunner & {
    readonly users: UserRepository;
    readonly sessions: SessionRepository;
    readonly recoveryCodes: RecoveryCodeRepository;
    readonly auditLog: AuditLogRepository;
  };
  /** `null` without DDNS_APP_SECRET: two-factor sign-in cannot be turned on then. */
  readonly secretBox: SecretBox | null;
  readonly totp: TotpAlgorithm;
  /**
   * Hashes recovery codes with a key the database does not hold (HMAC with a
   * key derived from the app secret), so a leaked database does not give them
   * away. `null` without DDNS_APP_SECRET.
   */
  readonly hashRecoveryCode: ((code: string) => string) | null;
  readonly passwordHasher: PasswordHasher;
  readonly clock: Clock;
  readonly verificationGate?: VerificationGate;
  readonly codeFailures?: RateLimit;
}

export interface TwoFactorStatus {
  /** Whether it can be turned on (DDNS_APP_SECRET is set). */
  readonly available: boolean;
  readonly enabled: boolean;
  /** Setup was started but no code confirmed yet. */
  readonly pending: boolean;
  readonly unusedRecoveryCodes: number;
}

export interface TotpSetup {
  /** Base32, for typing into an app. */
  readonly secret: string;
  /** `otpauth://` URI, shown as QR code. */
  readonly uri: string;
}

/** How a second factor was given. */
export type SecondFactorMethod = "totp" | "recovery";

/** What sign-in needs from two-factor sign-in. */
export interface SecondFactor {
  isEnabled(user: User): boolean;
  /** Checks a TOTP or recovery code; `null` if wrong, refused or the user is over the limit. */
  verifyLogin(user: User, code: string): Promise<SecondFactorMethod | null>;
}

export class TwoFactorService implements SecondFactor {
  readonly #deps: TwoFactorDependencies;
  readonly #gate: VerificationGate;
  readonly #codeFailures: FixedWindowRateLimiter;

  constructor(dependencies: TwoFactorDependencies) {
    this.#deps = dependencies;
    this.#gate = dependencies.verificationGate ?? new VerificationGate();
    this.#codeFailures = new FixedWindowRateLimiter(
      dependencies.codeFailures ?? DEFAULT_CODE_FAILURE_LIMIT,
      dependencies.clock,
    );
  }

  get available(): boolean {
    return this.#deps.secretBox !== null && this.#deps.hashRecoveryCode !== null;
  }

  isEnabled(user: User): boolean {
    return user.totpEnabledAt !== null;
  }

  status(user: User): TwoFactorStatus {
    return {
      available: this.available,
      enabled: this.isEnabled(user),
      pending: user.totpEnabledAt === null && user.totpSecretEnc !== null,
      unusedRecoveryCodes: this.#deps.repositories.recoveryCodes.countUnused(user.id),
    };
  }

  /**
   * Starts (or restarts) the setup with a new secret. Two-factor sign-in is
   * only on once a code from the app was confirmed.
   * @throws ValidationError
   */
  beginSetup(auth: Authenticated): TotpSetup {
    const box = this.#box();
    if (this.isEnabled(auth.user)) {
      throw new ValidationError("two-factor sign-in is already on");
    }
    const secret = this.#deps.totp.generateSecret();
    this.#deps.repositories.users.update(auth.user.id, {
      totpSecretEnc: box.seal(secret, SECRET_CONTEXT),
      totpLastStep: null,
    });
    return this.#setup(auth.user, secret);
  }

  /** The setup in progress (to show it again), or `null`. */
  pendingSetup(user: User): TotpSetup | null {
    if (user.totpEnabledAt !== null || user.totpSecretEnc === null || !this.available) {
      return null;
    }
    const secret = this.#secretOf(user);
    return secret === null ? null : this.#setup(user, secret);
  }

  /**
   * Turns two-factor sign-in on with the password and a code from the app, and
   * returns new recovery codes, shown only now. Other sessions of the user end.
   * The password keeps someone with a stolen session from locking the owner out.
   * @throws ValidationError
   */
  async confirmSetup(
    auth: Authenticated,
    password: string,
    code: string,
    ip: IpAddress | null,
  ): Promise<string[]> {
    const user = this.#current(auth.user.id);
    const secret = user.totpEnabledAt === null ? this.#secretOf(user) : null;
    if (secret === null) {
      throw new ValidationError("start the setup first");
    }
    await this.#checkPassword(user, password);
    const step = this.#checkCode(user, () =>
      this.#deps.totp.verify(secret, code, this.#deps.clock.now(), null),
    );
    if (step === null) {
      throw new ValidationError("the code is not valid; check the time on the device", {
        field: "code",
      });
    }
    const codes = this.#newRecoveryCodes();
    const { users, sessions, recoveryCodes, auditLog } = this.#deps.repositories;
    this.#deps.repositories.transaction(() => {
      users.update(user.id, {
        totpEnabledAt: new Date(this.#deps.clock.now()).toISOString(),
        totpLastStep: step,
      });
      recoveryCodes.replace(user.id, codes.map(this.#hash));
      sessions.deleteByUser(user.id, auth.session.idHash);
      audit(auditLog, actorOf(auth, ip), "user.2fa_enabled", "user", user.id);
    });
    return codes;
  }

  /** Turns two-factor sign-in off; needs the password. @throws ValidationError */
  async disable(auth: Authenticated, password: string, ip: IpAddress | null): Promise<void> {
    await this.#checkPassword(auth.user, password);
    this.#clear(auth.user.id, () =>
      audit(
        this.#deps.repositories.auditLog,
        actorOf(auth, ip),
        "user.2fa_disabled",
        "user",
        auth.user.id,
      ),
    );
  }

  /** Replaces the recovery codes; needs the password. @throws ValidationError */
  async regenerateRecoveryCodes(
    auth: Authenticated,
    password: string,
    ip: IpAddress | null,
  ): Promise<string[]> {
    if (!this.isEnabled(auth.user)) {
      throw new ValidationError("two-factor sign-in is off");
    }
    await this.#checkPassword(auth.user, password);
    const codes = this.#newRecoveryCodes();
    const { recoveryCodes, auditLog } = this.#deps.repositories;
    this.#deps.repositories.transaction(() => {
      recoveryCodes.replace(auth.user.id, codes.map(this.#hash));
      audit(auditLog, actorOf(auth, ip), "user.recovery_codes_regenerated", "user", auth.user.id);
    });
    return codes;
  }

  /**
   * Turns two-factor sign-in off for another user who lost their device, and
   * ends their sessions. Administrators turn their own off on the profile page.
   * @throws ForbiddenError, NotFoundError, ValidationError
   */
  reset(actor: Actor, userId: number): void {
    requireAdmin(actor);
    const user = this.#deps.repositories.users.findById(userId);
    if (user === null) {
      throw new NotFoundError(`user ${userId} does not exist`);
    }
    if (actor.kind === "user" && actor.userId === userId) {
      throw new ValidationError("turn off your own two-factor sign-in on the profile page");
    }
    if (!this.isEnabled(user) && user.totpSecretEnc === null) {
      throw new ValidationError(`${user.username} has no two-factor sign-in`);
    }
    this.#clear(user.id, () => {
      this.#deps.repositories.sessions.deleteByUser(user.id);
      audit(this.#deps.repositories.auditLog, actor, "user.2fa_reset", "user", user.id);
    });
  }

  async verifyLogin(user: User, code: string): Promise<SecondFactorMethod | null> {
    if (!this.isEnabled(user)) {
      return null;
    }
    const digits = code.replace(/\s/g, "");
    if (/^\d+$/.test(digits)) {
      const secret = this.#secretOf(user);
      if (secret === null) {
        return null; // DDNS_APP_SECRET missing or changed: an administrator must reset it
      }
      const step = this.#checkCode(user, () =>
        this.#deps.totp.verify(secret, digits, this.#deps.clock.now(), user.totpLastStep),
      );
      if (step === null) return null;
      this.#deps.repositories.users.update(user.id, { totpLastStep: step });
      return "totp";
    }
    const used = this.#checkCode(user, () =>
      this.#deps.hashRecoveryCode !== null &&
      this.#deps.repositories.recoveryCodes.use(user.id, this.#hash(code))
        ? true
        : null,
    );
    return used === null ? null : "recovery";
  }

  /** Runs a code check unless the user is over the limit; counts failures. */
  #checkCode<T>(user: User, check: () => T | null): T | null {
    const key = String(user.id);
    if (!this.#codeFailures.check(key).allowed) {
      return null;
    }
    const result = check();
    if (result === null) {
      this.#codeFailures.hit(key);
    }
    return result;
  }

  /** Checks the password, one check at a time and limited like codes. */
  async #checkPassword(user: User, password: string): Promise<void> {
    const key = `password:${user.id}`;
    if (!this.#codeFailures.check(key).allowed) {
      throw new ValidationError("too many attempts, try again later");
    }
    const checked = await this.#gate.run(`2fa:${user.id}`, () =>
      this.#deps.passwordHasher.verify(user.passwordHash, password),
    );
    if (!checked.ok) {
      throw new ValidationError("too many attempts, try again later");
    }
    if (!checked.value) {
      this.#codeFailures.hit(key);
      throw new ValidationError("the password is wrong", { field: "password" });
    }
  }

  #clear(userId: number, record: () => void): void {
    const { users, recoveryCodes } = this.#deps.repositories;
    this.#deps.repositories.transaction(() => {
      users.update(userId, { totpSecretEnc: null, totpEnabledAt: null, totpLastStep: null });
      recoveryCodes.deleteByUser(userId);
      record();
    });
  }

  #current(id: number): User {
    return this.#deps.repositories.users.findById(id) as User;
  }

  #secretOf(user: User): string | null {
    if (user.totpSecretEnc === null || this.#deps.secretBox === null) {
      return null;
    }
    try {
      return this.#deps.secretBox.open(user.totpSecretEnc, SECRET_CONTEXT);
    } catch {
      return null;
    }
  }

  #setup(user: User, secret: string): TotpSetup {
    return {
      secret,
      uri: this.#deps.totp.uri({ issuer: TOTP_ISSUER, account: user.username, secret }),
    };
  }

  #newRecoveryCodes(): string[] {
    return Array.from({ length: RECOVERY_CODE_COUNT }, () =>
      this.#deps.totp.generateRecoveryCode(),
    );
  }

  /** Hash of a recovery code, ignoring case, spaces and dashes. */
  #hash = (code: string): string =>
    (this.#deps.hashRecoveryCode as (code: string) => string)(
      code.toLowerCase().replace(/[\s-]/g, ""),
    );

  #box(): SecretBox {
    if (this.#deps.secretBox === null) {
      throw new ValidationError("two-factor sign-in needs DDNS_APP_SECRET to be set");
    }
    return this.#deps.secretBox;
  }
}
