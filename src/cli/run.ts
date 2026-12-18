/**
 * Command line for tasks without the web UI, e.g. creating the first
 * administrator: `node dist/cli/main.js user:create admin --admin`.
 */
import { parseArgs } from "node:util";
import { SYSTEM } from "../application/actor.js";
import { DuplicateError, NotFoundError, ValidationError } from "../application/errors.js";
import { type Clock, type PasswordHasher, systemClock } from "../application/ports.js";
import { UserService } from "../application/user-service.js";
import { ConfigError, type Environment, loadConfig, type ReadFile } from "../config.js";
import { createPasswordHasher } from "../infrastructure/crypto/password.js";
import { generatePassword } from "../infrastructure/crypto/tokens.js";
import { Database } from "../infrastructure/db/database.js";
import { MIGRATIONS } from "../infrastructure/db/migrations/index.js";
import { migrate } from "../infrastructure/db/migrator.js";
import { createRepositories } from "../infrastructure/db/repositories/index.js";
import { createLogger } from "../infrastructure/logging/logger.js";

export const USAGE = `Usage: node dist/cli/main.js <command>

Commands:
  user:create <username> [--email <address>] [--admin]
      Creates a user (role "user", or "admin" with --admin) and prints a
      temporary password that must be changed at the first sign-in.
  user:reset-password <username>
      Replaces the password with a temporary one and ends all sessions.
  help
      Shows this text.

The database and other settings come from the DDNS_* environment variables.`;

export interface CliIo {
  readonly env: Environment;
  readonly readFile?: ReadFile;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly clock?: Clock;
  readonly passwordHasher?: PasswordHasher;
  readonly newPassword?: () => string;
}

/** Runs one command; returns the process exit code. */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  const [command, ...rest] = argv;
  if (command === undefined || command === "help" || command === "--help" || command === "-h") {
    io.out(USAGE);
    return 0;
  }
  if (command !== "user:create" && command !== "user:reset-password") {
    io.err(`Unknown command "${command}".\n\n${USAGE}`);
    return 2;
  }

  let args: ReturnType<typeof parseCommand>;
  try {
    args = parseCommand(rest);
  } catch (error) {
    io.err(`${(error as Error).message}\n\n${USAGE}`);
    return 2;
  }
  if (args.username === undefined) {
    io.err(`${command} needs a username.\n\n${USAGE}`);
    return 2;
  }

  let db: Database | undefined;
  try {
    const config = loadConfig(io.env, io.readFile);
    const clock = io.clock ?? systemClock;
    db = Database.open(config.databasePath);
    migrate(db, MIGRATIONS, () => clock.now());
    const repositories = createRepositories(db, clock);
    const users = new UserService({
      repositories,
      passwordHasher: io.passwordHasher ?? createPasswordHasher(),
      newPassword: io.newPassword ?? (() => generatePassword()),
      clock,
      // The CLI reports to the terminal itself; service logs would only repeat it.
      logger: createLogger("silent"),
    });

    if (command === "user:create") {
      const { user, temporaryPassword } = await users.create(SYSTEM, {
        username: args.username,
        email: args.email ?? null,
        role: args.admin ? "admin" : "user",
      });
      io.out(`Created ${user.role === "admin" ? "administrator" : "user"} "${user.username}".`);
      io.out(`Temporary password: ${temporaryPassword}`);
      io.out("It must be changed at the first sign-in.");
      return 0;
    }

    const user = repositories.users.findByLogin(args.username);
    if (user === null) {
      throw new NotFoundError(`user "${args.username}" does not exist`);
    }
    const temporaryPassword = await users.resetPassword(SYSTEM, user.id);
    io.out(`Password of "${user.username}" reset; all sessions ended.`);
    io.out(`Temporary password: ${temporaryPassword}`);
    io.out("It must be changed at the next sign-in.");
    return 0;
  } catch (error) {
    if (
      error instanceof ConfigError ||
      error instanceof ValidationError ||
      error instanceof DuplicateError ||
      error instanceof NotFoundError
    ) {
      io.err(`Error: ${error.message}`);
      return 1;
    }
    throw error;
  } finally {
    db?.close();
  }
}

function parseCommand(args: readonly string[]) {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      email: { type: "string" },
      admin: { type: "boolean", default: false },
    },
  });
  if (positionals.length > 1) {
    throw new Error(`Unexpected arguments: ${positionals.slice(1).join(" ")}`);
  }
  return { username: positionals[0], email: values.email, admin: values.admin };
}
