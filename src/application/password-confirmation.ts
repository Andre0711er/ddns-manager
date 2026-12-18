/**
 * Confirms a signed-in user's password before something sensitive, e.g.
 * showing a stored update secret again. Checks run through the verification
 * gate (one at a time per user), and wrong passwords are limited per user.
 */
import type { User } from "../domain/entities.js";
import { ValidationError } from "./errors.js";
import type { Clock, PasswordHasher } from "./ports.js";
import { FixedWindowRateLimiter, type RateLimit } from "./rate-limiter.js";
import { VerificationGate } from "./verification-gate.js";

/** Wrong passwords per user before confirmations are refused for a while. */
export const DEFAULT_CONFIRMATION_FAILURE_LIMIT: RateLimit = { limit: 10, windowMs: 15 * 60_000 };

export interface PasswordConfirmationDependencies {
  readonly passwordHasher: PasswordHasher;
  readonly clock: Clock;
  readonly verificationGate?: VerificationGate;
  readonly failures?: RateLimit;
}

export class PasswordConfirmation {
  readonly #hasher: PasswordHasher;
  readonly #gate: VerificationGate;
  readonly #failures: FixedWindowRateLimiter;

  constructor(dependencies: PasswordConfirmationDependencies) {
    this.#hasher = dependencies.passwordHasher;
    this.#gate = dependencies.verificationGate ?? new VerificationGate();
    this.#failures = new FixedWindowRateLimiter(
      dependencies.failures ?? DEFAULT_CONFIRMATION_FAILURE_LIMIT,
      dependencies.clock,
    );
  }

  /** @throws ValidationError if the password is wrong or there were too many attempts */
  async confirm(user: User, password: string): Promise<void> {
    const key = String(user.id);
    if (!this.#failures.check(key).allowed) {
      throw new ValidationError("too many attempts, try again later");
    }
    const checked = await this.#gate.run(`confirm:${user.id}`, () =>
      this.#hasher.verify(user.passwordHash, password),
    );
    if (!checked.ok) {
      throw new ValidationError("too many attempts, try again later");
    }
    if (!checked.value) {
      this.#failures.hit(key);
      throw new ValidationError("the password is wrong", { field: "password" });
    }
  }
}
