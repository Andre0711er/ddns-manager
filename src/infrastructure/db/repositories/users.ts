import { NotFoundError } from "../../../application/errors.js";
import type { Clock, NewUser, UserChanges, UserRepository } from "../../../application/ports.js";
import type { User } from "../../../domain/entities.js";
import type { Role } from "../../../domain/users.js";
import type { Database, SqlRow } from "../database.js";
import {
  bool,
  flag,
  integer,
  isoNow,
  nullableInteger,
  nullableText,
  text,
  translateConstraints,
} from "./rows.js";

function toUser(row: SqlRow): User {
  return {
    id: integer(row, "id"),
    username: text(row, "username"),
    email: nullableText(row, "email"),
    passwordHash: text(row, "password_hash"),
    role: text(row, "role") as Role,
    mustChangePassword: bool(row, "must_change_password"),
    disabledAt: nullableText(row, "disabled_at"),
    lastLoginAt: nullableText(row, "last_login_at"),
    totpSecretEnc: nullableText(row, "totp_secret_enc"),
    totpEnabledAt: nullableText(row, "totp_enabled_at"),
    totpLastStep: nullableInteger(row, "totp_last_step"),
    createdAt: text(row, "created_at"),
    updatedAt: text(row, "updated_at"),
  };
}

const DUPLICATE = { duplicate: "the username or email address is already taken" };

export class SqliteUserRepository implements UserRepository {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  create(user: NewUser): User {
    const now = isoNow(this.clock);
    const { lastInsertRowid } = translateConstraints(DUPLICATE, () =>
      this.db.run(
        `INSERT INTO users (username, email, password_hash, role, must_change_password, created_at, updated_at)
         VALUES (:username, :email, :passwordHash, :role, :mustChange, :now, :now)`,
        {
          username: user.username,
          email: user.email,
          passwordHash: user.passwordHash,
          role: user.role,
          mustChange: flag(user.mustChangePassword),
          now,
        },
      ),
    );
    return this.findById(lastInsertRowid) as User;
  }

  findById(id: number): User | null {
    const row = this.db.get("SELECT * FROM users WHERE id = :id", { id });
    return row === undefined ? null : toUser(row);
  }

  findByLogin(login: string): User | null {
    const row = this.db.get(
      "SELECT * FROM users WHERE username = :login OR email = :login ORDER BY username = :login DESC LIMIT 1",
      { login: login.trim() },
    );
    return row === undefined ? null : toUser(row);
  }

  list(): User[] {
    return this.db.all("SELECT * FROM users ORDER BY username").map(toUser);
  }

  count(): number {
    return integer(this.db.get("SELECT COUNT(*) AS n FROM users") as SqlRow, "n");
  }

  countActiveAdmins(): number {
    return integer(
      this.db.get(
        "SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled_at IS NULL",
      ) as SqlRow,
      "n",
    );
  }

  update(id: number, changes: UserChanges): User {
    const current = this.findById(id);
    if (current === null) {
      throw new NotFoundError(`user ${id} does not exist`);
    }
    translateConstraints(DUPLICATE, () =>
      this.db.run(
        `UPDATE users SET email = :email, password_hash = :passwordHash, role = :role,
           must_change_password = :mustChange, disabled_at = :disabledAt,
           last_login_at = :lastLoginAt, totp_secret_enc = :totpSecretEnc,
           totp_enabled_at = :totpEnabledAt, totp_last_step = :totpLastStep, updated_at = :now
         WHERE id = :id`,
        {
          id,
          email: changes.email === undefined ? current.email : changes.email,
          passwordHash: changes.passwordHash ?? current.passwordHash,
          role: changes.role ?? current.role,
          mustChange: flag(changes.mustChangePassword ?? current.mustChangePassword),
          disabledAt: changes.disabledAt === undefined ? current.disabledAt : changes.disabledAt,
          lastLoginAt: changes.lastLoginAt ?? current.lastLoginAt,
          totpSecretEnc:
            changes.totpSecretEnc === undefined ? current.totpSecretEnc : changes.totpSecretEnc,
          totpEnabledAt:
            changes.totpEnabledAt === undefined ? current.totpEnabledAt : changes.totpEnabledAt,
          totpLastStep:
            changes.totpLastStep === undefined ? current.totpLastStep : changes.totpLastStep,
          now: isoNow(this.clock),
        },
      ),
    );
    return this.findById(id) as User;
  }

  delete(id: number): boolean {
    return this.db.run("DELETE FROM users WHERE id = :id", { id }).changes > 0;
  }
}
