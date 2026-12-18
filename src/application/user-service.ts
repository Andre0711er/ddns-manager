/**
 * User administration (admins only): create, change role, disable, reset
 * password, delete. New and reset accounts get a generated password that must
 * be changed at the next login. Every change is recorded in the audit log.
 */
import type { AuditEntry, User } from "../domain/entities.js";
import { normalizeEmail, normalizeUsername, ROLES, type Role } from "../domain/users.js";
import { type Actor, audit, diffFields, requireAdmin } from "./actor.js";
import { NotFoundError, ValidationError } from "./errors.js";
import type {
  AuditLogRepository,
  Clock,
  PasswordHasher,
  ServiceLogger,
  SessionRepository,
  TransactionRunner,
  UserChanges,
  UserRepository,
} from "./ports.js";

export interface UserServiceDependencies {
  readonly repositories: TransactionRunner & {
    readonly users: UserRepository;
    readonly sessions: SessionRepository;
    readonly auditLog: AuditLogRepository;
  };
  readonly passwordHasher: PasswordHasher;
  /** Generates temporary passwords. */
  readonly newPassword: () => string;
  readonly clock: Clock;
  readonly logger: ServiceLogger;
}

export interface NewUserInput {
  readonly username: string;
  readonly email?: string | null;
  readonly role: Role;
}

export interface UserUpdate {
  readonly email?: string | null;
  readonly role?: Role;
  readonly disabled?: boolean;
}

const AUDITED_FIELDS = ["email", "role", "disabledAt"] as const;

export class UserService {
  readonly #deps: UserServiceDependencies;

  constructor(dependencies: UserServiceDependencies) {
    this.#deps = dependencies;
  }

  list(actor: Actor): User[] {
    requireAdmin(actor);
    return this.#deps.repositories.users.list();
  }

  /** Audit entries, newest first. @throws ForbiddenError (admins only) */
  auditLog(actor: Actor, page: { readonly limit: number; readonly offset: number }): AuditEntry[] {
    requireAdmin(actor);
    return this.#deps.repositories.auditLog.list(page);
  }

  /** @throws ForbiddenError, NotFoundError */
  get(actor: Actor, id: number): User {
    requireAdmin(actor);
    return this.#find(id);
  }

  /**
   * Creates an account with a generated password that must be changed at the
   * first login. @throws ForbiddenError, ValidationError, DuplicateError
   */
  async create(
    actor: Actor,
    input: NewUserInput,
  ): Promise<{ readonly user: User; readonly temporaryPassword: string }> {
    requireAdmin(actor);
    const username = normalizeUsername(input.username);
    if (!username.ok) {
      throw new ValidationError(username.error);
    }
    const email = this.#email(input.email);
    const role = this.#role(input.role);
    const temporaryPassword = this.#deps.newPassword();
    const passwordHash = await this.#deps.passwordHasher.hash(temporaryPassword);
    const { users, auditLog } = this.#deps.repositories;
    const user = this.#deps.repositories.transaction(() => {
      const created = users.create({
        username: username.value,
        email,
        role,
        passwordHash,
        mustChangePassword: true,
      });
      audit(auditLog, actor, "user.created", "user", created.id, {
        username: created.username,
        email: created.email,
        role: created.role,
      });
      return created;
    });
    this.#deps.logger.info({ userId: user.id, role }, "user created");
    return { user, temporaryPassword };
  }

  /**
   * Creates the first administrator from the configuration, only while no
   * user exists. The password must be changed at the first login.
   * Returns `null` if users exist already.
   */
  async createInitialAdmin(username: string, password: string): Promise<User | null> {
    const { users, auditLog } = this.#deps.repositories;
    if (users.count() > 0) {
      return null;
    }
    const name = normalizeUsername(username);
    if (!name.ok) {
      throw new ValidationError(`initial admin: ${name.error}`);
    }
    if (password === "") {
      throw new ValidationError("initial admin: the password must not be empty");
    }
    const passwordHash = await this.#deps.passwordHasher.hash(password);
    return this.#deps.repositories.transaction(() => {
      if (users.count() > 0) {
        return null;
      }
      const user = users.create({
        username: name.value,
        email: null,
        role: "admin",
        passwordHash,
        mustChangePassword: true,
      });
      audit(auditLog, { kind: "system" }, "user.created", "user", user.id, {
        username: user.username,
        role: user.role,
        source: "initial admin",
      });
      this.#deps.logger.info({ userId: user.id }, "initial administrator created");
      return user;
    });
  }

  /**
   * Changes email, role or the disabled state. Disabling ends the user's
   * sessions. The last active administrator can neither be demoted nor
   * disabled, and nobody can demote or disable themselves.
   * @throws ForbiddenError, NotFoundError, ValidationError, DuplicateError
   */
  update(actor: Actor, id: number, update: UserUpdate): User {
    requireAdmin(actor);
    const current = this.#find(id);
    const changes: { -readonly [K in keyof UserChanges]: UserChanges[K] } = {};
    if (update.email !== undefined) changes.email = this.#email(update.email);
    if (update.role !== undefined) changes.role = this.#role(update.role);
    if (update.disabled !== undefined) {
      const disabled = current.disabledAt !== null;
      if (update.disabled !== disabled) {
        changes.disabledAt = update.disabled
          ? new Date(this.#deps.clock.now()).toISOString()
          : null;
      }
    }

    const losesAdmin =
      current.role === "admin" &&
      current.disabledAt === null &&
      ((changes.role !== undefined && changes.role !== "admin") ||
        typeof changes.disabledAt === "string");
    if (losesAdmin) {
      this.#guardAdminLoss(actor, current, "demote or disable");
    }

    const { users, sessions, auditLog } = this.#deps.repositories;
    return this.#deps.repositories.transaction(() => {
      const updated = users.update(id, changes);
      if (typeof changes.disabledAt === "string") {
        sessions.deleteByUser(id);
      }
      const diff = diffFields(current, updated, AUDITED_FIELDS);
      if (diff !== null) {
        audit(auditLog, actor, "user.updated", "user", id, diff);
      }
      return updated;
    });
  }

  /**
   * Replaces the password with a generated one that must be changed at the
   * next login, and ends the user's sessions.
   * @throws ForbiddenError, NotFoundError
   */
  async resetPassword(actor: Actor, id: number): Promise<string> {
    requireAdmin(actor);
    this.#find(id);
    const temporaryPassword = this.#deps.newPassword();
    const passwordHash = await this.#deps.passwordHasher.hash(temporaryPassword);
    const { users, sessions, auditLog } = this.#deps.repositories;
    this.#deps.repositories.transaction(() => {
      users.update(id, { passwordHash, mustChangePassword: true });
      sessions.deleteByUser(id);
      audit(auditLog, actor, "user.password_reset", "user", id);
    });
    return temporaryPassword;
  }

  /** @throws ForbiddenError, NotFoundError, ValidationError */
  delete(actor: Actor, id: number): void {
    requireAdmin(actor);
    const current = this.#find(id);
    if (current.role === "admin" && current.disabledAt === null) {
      this.#guardAdminLoss(actor, current, "delete");
    } else if (actor.kind === "user" && actor.userId === id) {
      throw new ValidationError("you cannot delete yourself");
    }
    const { users, auditLog } = this.#deps.repositories;
    this.#deps.repositories.transaction(() => {
      users.delete(id);
      audit(auditLog, actor, "user.deleted", "user", id, { username: current.username });
    });
  }

  #guardAdminLoss(actor: Actor, target: User, verb: string): void {
    if (actor.kind === "user" && actor.userId === target.id) {
      throw new ValidationError(`you cannot ${verb} yourself`);
    }
    if (this.#deps.repositories.users.countActiveAdmins() <= 1) {
      throw new ValidationError(
        `the last active administrator cannot be ${verb === "delete" ? "deleted" : "demoted or disabled"}`,
      );
    }
  }

  #find(id: number): User {
    const user = this.#deps.repositories.users.findById(id);
    if (user === null) {
      throw new NotFoundError(`user ${id} does not exist`);
    }
    return user;
  }

  #email(input: string | null | undefined): string | null {
    const email = normalizeEmail(input);
    if (!email.ok) {
      throw new ValidationError(email.error);
    }
    return email.value;
  }

  #role(role: string): Role {
    if (!(ROLES as readonly string[]).includes(role)) {
      throw new ValidationError(`unknown role "${role}"`);
    }
    return role as Role;
  }
}
