/**
 * Sign-in for the web UI: password login with rate limits, server-side
 * sessions with idle and absolute timeouts, logout and password changes.
 */

import type { Session, User } from "../domain/entities.js";
import type { IpAddress } from "../domain/ip.js";
import { passwordProblem } from "../domain/users.js";
import { type Actor, audit, type UserActor } from "./actor.js";
import { ValidationError } from "./errors.js";
import type {
  AuditLogRepository,
  Clock,
  PasswordHasher,
  ServiceLogger,
  SessionRepository,
  TokenService,
  TransactionRunner,
  UserRepository,
} from "./ports.js";
import { FixedWindowRateLimiter, type RateLimit } from "./rate-limiter.js";
import type { SecondFactor, SecondFactorMethod } from "./two-factor-service.js";
import { callerKey } from "./update-service.js";
import { GATE_RETRY_AFTER_MS, VerificationGate } from "./verification-gate.js";

export interface SessionSettings {
  /** A session ends after this long without a request. */
  readonly idleTimeoutMs: number;
  /** A session ends this long after the login, however active it is. */
  readonly maxAgeMs: number;
}

export interface LoginLimits {
  /** Failed logins per caller address (IPv6: per /64). */
  readonly addressFailures: RateLimit;
  /** Failed logins per account (or login name); addresses that signed in to it before are exempt. */
  readonly accountFailures: RateLimit;
}

export const DEFAULT_LOGIN_LIMITS: LoginLimits = {
  addressFailures: { limit: 10, windowMs: 15 * 60_000 },
  accountFailures: { limit: 10, windowMs: 15 * 60_000 },
};

/** Addresses remembered per account as "has signed in successfully". */
const MAX_KNOWN_ADDRESSES_PER_ACCOUNT = 16;

/** `last_seen_at` is written at most this often, not on every request. */
export const TOUCH_INTERVAL_MS = 60_000;

export interface AuthServiceDependencies {
  readonly repositories: TransactionRunner & {
    readonly users: UserRepository;
    readonly sessions: SessionRepository;
    readonly auditLog: AuditLogRepository;
  };
  readonly passwordHasher: PasswordHasher;
  readonly tokens: TokenService;
  readonly clock: Clock;
  readonly logger: ServiceLogger;
  readonly sessions: SessionSettings;
  readonly limits?: Partial<LoginLimits>;
  /** Shared with the update API in production, so both together stay within the limit. */
  readonly verificationGate?: VerificationGate;
  /** Two-factor sign-in; without it, a password is enough. */
  readonly secondFactor?: SecondFactor;
  /** Pending second factors kept at most (oldest dropped first). Default 10 000. */
  readonly maxChallenges?: number;
}

export interface LoginAttempt {
  /** Username or email address. */
  readonly login: string;
  readonly password: string;
  readonly ip: IpAddress | null;
  readonly userAgent: string | null;
}

export type LoginResult =
  | {
      readonly ok: true;
      /** Goes into the cookie; only its hash is stored. */
      readonly token: string;
      readonly session: Session;
      readonly user: User;
    }
  | { readonly ok: false; readonly reason: "invalid" }
  | { readonly ok: false; readonly reason: "rate_limited"; readonly retryAfterMs: number }
  /** Password correct, a code is needed next; `challenge` goes into a short-lived cookie. */
  | { readonly ok: false; readonly reason: "second_factor"; readonly challenge: string }
  /** Wrong code; the challenge stays valid for a few more tries. */
  | { readonly ok: false; readonly reason: "invalid_code" }
  /** The challenge is unknown, expired or used up: sign in again. */
  | { readonly ok: false; readonly reason: "expired" };

export interface SecondFactorAttempt {
  readonly challenge: string | undefined;
  readonly code: string;
  readonly ip: IpAddress | null;
  readonly userAgent: string | null;
}

/** How long the code may take after the password, and how many wrong codes it gets. */
export const SECOND_FACTOR_TTL_MS = 5 * 60_000;
export const SECOND_FACTOR_ATTEMPTS = 5;
const DEFAULT_MAX_CHALLENGES = 10_000;

interface Challenge {
  readonly userId: number;
  readonly expiresAt: number;
  readonly addressKey: string;
  readonly accountKey: string;
  attempts: number;
}

export interface Authenticated {
  readonly user: User;
  readonly session: Session;
}

/** The actor for a signed-in user. */
export function actorOf({ user }: Authenticated, ip: IpAddress | null): UserActor {
  return {
    kind: "user",
    userId: user.id,
    username: user.username,
    role: user.role,
    ip: ip?.text ?? null,
  };
}

export class AuthService {
  readonly #deps: AuthServiceDependencies;
  readonly #addressFailures: FixedWindowRateLimiter;
  readonly #accountFailures: FixedWindowRateLimiter;
  /** Per account, the addresses (IPv6: /64) that signed in successfully, newest last. */
  readonly #knownAddresses = new Map<string, string[]>();

  readonly #gate: VerificationGate;
  /** Pending second factors by the hash of their challenge token. */
  readonly #challenges = new Map<string, Challenge>();
  readonly #maxChallenges: number;

  constructor(dependencies: AuthServiceDependencies) {
    this.#deps = dependencies;
    this.#gate = dependencies.verificationGate ?? new VerificationGate();
    this.#maxChallenges = dependencies.maxChallenges ?? DEFAULT_MAX_CHALLENGES;
    const limits = { ...DEFAULT_LOGIN_LIMITS, ...dependencies.limits };
    this.#addressFailures = new FixedWindowRateLimiter(limits.addressFailures, dependencies.clock);
    this.#accountFailures = new FixedWindowRateLimiter(limits.accountFailures, dependencies.clock);
  }

  /**
   * Checks the credentials and opens a new session. Every failure looks the
   * same to the caller, whether the user exists, is disabled or typed a wrong
   * password; unknown users cost the same hashing work as known ones.
   */
  async login(attempt: LoginAttempt): Promise<LoginResult> {
    const { users } = this.#deps.repositories;
    const addressKey = callerKey(attempt.ip);
    const login = attempt.login.trim().toLowerCase();
    const user = login === "" ? null : users.findByLogin(login);
    // Counted per account (whether it was named by username or email), and
    // per name for logins that match no account.
    const accountKey = user === null ? `name:${login}` : `user:${user.id}`;

    const blocked = (limiter: FixedWindowRateLimiter, key: string, exempt: boolean) => {
      const decision = limiter.check(key);
      if (decision.allowed || exempt) {
        return null;
      }
      if (limiter.claimReport(key)) {
        this.#deps.logger.warn({ ip: attempt.ip?.text ?? null }, "login rate limit reached");
      }
      return { ok: false, reason: "rate_limited", retryAfterMs: decision.retryAfterMs } as const;
    };
    // Addresses that signed in to the account before stay allowed while the
    // account is under attack, so an attacker cannot lock its owner out.
    const known = this.#knownAddresses.get(accountKey)?.includes(addressKey) ?? false;
    const refusal =
      blocked(this.#addressFailures, addressKey, false) ??
      blocked(this.#accountFailures, accountKey, known);
    if (refusal !== null) {
      return refusal;
    }

    // Not counted as a failure when refused: no password was checked.
    const checked = await this.#gate.run(addressKey, async () => {
      if (user !== null && user.disabledAt === null) {
        return this.#deps.passwordHasher.verify(user.passwordHash, attempt.password);
      }
      await this.#deps.passwordHasher.verifyDummy(attempt.password);
      return false;
    });
    if (!checked.ok) {
      return { ok: false, reason: "rate_limited", retryAfterMs: GATE_RETRY_AFTER_MS };
    }
    const valid = checked.value;
    if (!valid || user === null) {
      this.#addressFailures.hit(addressKey);
      this.#accountFailures.hit(accountKey);
      this.#deps.logger.warn({ ip: attempt.ip?.text ?? null }, "login failed");
      return { ok: false, reason: "invalid" };
    }

    if (this.#deps.secondFactor?.isEnabled(user) === true) {
      return {
        ok: false,
        reason: "second_factor",
        challenge: this.#challenge(user, addressKey, accountKey),
      };
    }
    return this.#openSession(user, addressKey, accountKey, attempt, null);
  }

  /**
   * The second step of a sign-in with two-factor sign-in: checks the TOTP or
   * recovery code for the challenge from `login` and opens the session.
   */
  async completeSecondFactor(attempt: SecondFactorAttempt): Promise<LoginResult> {
    const key = attempt.challenge === undefined ? null : this.#deps.tokens.hash(attempt.challenge);
    const challenge = key === null ? undefined : this.#challenges.get(key);
    const user =
      challenge === undefined || challenge.expiresAt <= this.#deps.clock.now()
        ? null
        : this.#deps.repositories.users.findById(challenge.userId);
    if (key === null || challenge === undefined || user === null || user.disabledAt !== null) {
      if (key !== null) this.#challenges.delete(key);
      return { ok: false, reason: "expired" };
    }
    // Addresses that signed in before stay allowed while the account is under
    // attack, as in the password step, so an attacker cannot lock the owner out.
    const known =
      this.#knownAddresses.get(challenge.accountKey)?.includes(challenge.addressKey) ?? false;
    const decision = this.#accountFailures.check(challenge.accountKey);
    if (!decision.allowed && !known) {
      return { ok: false, reason: "rate_limited", retryAfterMs: decision.retryAfterMs };
    }
    const method = await (this.#deps.secondFactor as SecondFactor).verifyLogin(user, attempt.code);
    if (method === null) {
      this.#addressFailures.hit(challenge.addressKey);
      this.#accountFailures.hit(challenge.accountKey);
      this.#deps.logger.warn({ ip: attempt.ip?.text ?? null }, "second factor failed");
      challenge.attempts++;
      if (challenge.attempts >= SECOND_FACTOR_ATTEMPTS) {
        this.#challenges.delete(key);
        return { ok: false, reason: "expired" };
      }
      return { ok: false, reason: "invalid_code" };
    }
    this.#challenges.delete(key);
    return this.#openSession(user, challenge.addressKey, challenge.accountKey, attempt, method);
  }

  #challenge(user: User, addressKey: string, accountKey: string): string {
    const now = this.#deps.clock.now();
    for (const [key, entry] of this.#challenges) {
      const full = this.#challenges.size >= this.#maxChallenges;
      if (entry.expiresAt <= now || full) {
        this.#challenges.delete(key);
      }
    }
    const token = this.#deps.tokens.generate();
    this.#challenges.set(this.#deps.tokens.hash(token), {
      userId: user.id,
      expiresAt: now + SECOND_FACTOR_TTL_MS,
      addressKey,
      accountKey,
      attempts: 0,
    });
    return token;
  }

  #openSession(
    user: User,
    addressKey: string,
    accountKey: string,
    attempt: Pick<LoginAttempt, "ip" | "userAgent">,
    method: SecondFactorMethod | null,
  ): LoginResult {
    const { users, sessions, auditLog } = this.#deps.repositories;
    this.#rememberAddress(accountKey, addressKey);
    const token = this.#deps.tokens.generate();
    const now = this.#deps.clock.now();
    const session = this.#deps.repositories.transaction(() => {
      users.update(user.id, { lastLoginAt: new Date(now).toISOString() });
      const created = sessions.create({
        idHash: this.#deps.tokens.hash(token),
        userId: user.id,
        csrfToken: this.#deps.tokens.generate(),
        expiresAt: new Date(now + this.#deps.sessions.maxAgeMs).toISOString(),
        ip: attempt.ip?.text ?? null,
        userAgent: attempt.userAgent,
      });
      audit(
        auditLog,
        actorOf({ user, session: created }, attempt.ip),
        "auth.login",
        "user",
        user.id,
        method === null ? null : { secondFactor: method },
      );
      return created;
    });
    this.#deps.logger.info({ userId: user.id }, "login");
    return { ok: true, token, session, user: users.findById(user.id) as User };
  }

  /**
   * The user and session for a session token, or `null` if the session does
   * not exist, has expired (idle or absolute) or the user is disabled.
   * Expired sessions are deleted on the way.
   */
  authenticate(token: string | undefined): Authenticated | null {
    if (token === undefined || token === "") {
      return null;
    }
    const { users, sessions } = this.#deps.repositories;
    const session = sessions.findByIdHash(this.#deps.tokens.hash(token));
    if (session === null) {
      return null;
    }
    const now = this.#deps.clock.now();
    const idleSince = now - Date.parse(session.lastSeenAt);
    const user = users.findById(session.userId);
    if (
      Date.parse(session.expiresAt) <= now ||
      idleSince > this.#deps.sessions.idleTimeoutMs ||
      user === null ||
      user.disabledAt !== null
    ) {
      sessions.delete(session.idHash);
      return null;
    }
    if (idleSince >= TOUCH_INTERVAL_MS) {
      sessions.touch(session.idHash);
    }
    return { user, session };
  }

  /** Ends the session of this token (if any). */
  logout(token: string | undefined, actor: Actor): void {
    if (token === undefined || token === "") {
      return;
    }
    const { sessions, auditLog } = this.#deps.repositories;
    const idHash = this.#deps.tokens.hash(token);
    const session = sessions.findByIdHash(idHash);
    if (session === null) {
      return;
    }
    this.#deps.repositories.transaction(() => {
      sessions.delete(idHash);
      audit(auditLog, actor, "auth.logout", "user", session.userId);
    });
  }

  /**
   * Sets a new password for the signed-in user, clears a forced change and
   * ends all of their other sessions.
   * @throws ValidationError
   */
  async changePassword(
    auth: Authenticated,
    currentPassword: string,
    newPassword: string,
    ip: IpAddress | null,
  ): Promise<void> {
    const { users, sessions, auditLog } = this.#deps.repositories;
    const accountKey = `password:${auth.user.id}`;
    if (!this.#accountFailures.check(accountKey).allowed) {
      throw new ValidationError("too many attempts, try again later");
    }
    const checked = await this.#gate.run(accountKey, () =>
      this.#deps.passwordHasher.verify(auth.user.passwordHash, currentPassword),
    );
    if (!checked.ok) {
      throw new ValidationError("too many attempts, try again later");
    }
    if (!checked.value) {
      this.#accountFailures.hit(accountKey);
      throw new ValidationError("the current password is wrong");
    }
    const problem =
      newPassword === currentPassword
        ? "the new password must differ from the current one"
        : passwordProblem(newPassword, auth.user.username);
    if (problem !== null) {
      throw new ValidationError(problem);
    }
    const passwordHash = await this.#deps.passwordHasher.hash(newPassword);
    this.#deps.repositories.transaction(() => {
      users.update(auth.user.id, { passwordHash, mustChangePassword: false });
      sessions.deleteByUser(auth.user.id, auth.session.idHash);
      audit(auditLog, actorOf(auth, ip), "user.password_changed", "user", auth.user.id);
    });
  }

  /** The signed-in user's sessions, newest activity first. */
  sessionsOf(auth: Authenticated): Session[] {
    return this.#deps.repositories.sessions.listByUser(auth.user.id);
  }

  /** Ends one of the user's own sessions; false if it is not theirs or does not exist. */
  revokeSession(auth: Authenticated, idHash: string, ip: IpAddress | null): boolean {
    const { sessions, auditLog } = this.#deps.repositories;
    const session = sessions.findByIdHash(idHash);
    if (session === null || session.userId !== auth.user.id) {
      return false;
    }
    this.#deps.repositories.transaction(() => {
      sessions.delete(idHash);
      audit(auditLog, actorOf(auth, ip), "auth.session_revoked", "user", auth.user.id);
    });
    return true;
  }

  #rememberAddress(accountKey: string, addressKey: string): void {
    const known = (this.#knownAddresses.get(accountKey) ?? []).filter((key) => key !== addressKey);
    known.push(addressKey);
    this.#knownAddresses.set(accountKey, known.slice(-MAX_KNOWN_ADDRESSES_PER_ACCOUNT));
  }

  /** Removes sessions that have ended; returns how many. */
  purgeExpiredSessions(): number {
    const cutoff = new Date(this.#deps.clock.now() - this.#deps.sessions.idleTimeoutMs);
    return this.#deps.repositories.sessions.deleteExpired(cutoff.toISOString());
  }
}
