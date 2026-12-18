/**
 * Command line for tasks without the web UI, e.g. creating the first
 * administrator: `node dist/cli/main.js user:create admin --admin`.
 */
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { SYSTEM } from "../application/actor.js";
import { DnsSyncService } from "../application/dns-sync.js";
import { DuplicateError, NotFoundError, ValidationError } from "../application/errors.js";
import { type ImportPlan, LegacyImportService } from "../application/legacy-import.js";
import {
  type Clock,
  type DnsProvider,
  type PasswordHasher,
  systemClock,
} from "../application/ports.js";
import { TwoFactorService } from "../application/two-factor-service.js";
import { UserService } from "../application/user-service.js";
import { ConfigError, type Environment, loadConfig, type ReadFile } from "../config.js";
import {
  DNS_PROVIDER_NAMES,
  type DnsProviderName,
  type ManagedDomain,
} from "../domain/entities.js";
import { createUlidGenerator } from "../domain/ulid.js";
import { createPasswordHasher } from "../infrastructure/crypto/password.js";
import { createSecretBox } from "../infrastructure/crypto/secret-box.js";
import { generatePassword } from "../infrastructure/crypto/tokens.js";
import { totpAlgorithm } from "../infrastructure/crypto/totp.js";
import { Database } from "../infrastructure/db/database.js";
import { MIGRATIONS } from "../infrastructure/db/migrations/index.js";
import { migrate } from "../infrastructure/db/migrator.js";
import { createRepositories } from "../infrastructure/db/repositories/index.js";
import { HetznerCloudProvider } from "../infrastructure/dns/hetzner-cloud.js";
import {
  LegacyDatabaseError,
  readLegacyDatabase,
} from "../infrastructure/legacy/go-ddns-database.js";
import { createLogger } from "../infrastructure/logging/logger.js";

export const USAGE = `Usage: node dist/cli/main.js <command>

Commands:
  user:create <username> [--email <address>] [--admin]
      Creates a user (role "user", or "admin" with --admin) and prints a
      temporary password that must be changed at the first sign-in.
  user:reset-password <username>
      Replaces the password with a temporary one and ends all sessions.
  user:reset-2fa <username>
      Turns off two-factor sign-in of a user who lost their device (also an
      administrator who locked themselves out) and ends all sessions.
  import-legacy <path> [--zone <domain>=<zone>]... [--provider hetzner|dry-run] [--dry-run]
      Imports hosts, CNAMEs and the update log from the database of the Go
      docker-ddns-server (opened read-only). New domains need their DNS zone,
      e.g. --zone dyndns.example.com=example.com, and get the provider given
      with --provider (default hetzner). It can run again: existing hosts get
      the legacy address, TTL and password; nothing is created twice.
      --dry-run only shows what would happen.
  dns:check
      Compares the records of all hosts and CNAMEs with Hetzner without
      changing anything, whatever DDNS_PROVIDER_MODE says (needs
      DDNS_HETZNER_API_TOKEN). Exit code 0: all match, 3: differences,
      1: a zone could not be read.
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
  /** Replaces DNS providers (tests); otherwise Hetzner is built from the token. */
  readonly dnsProviders?: Partial<Record<DnsProviderName, DnsProvider>>;
}

const COMMANDS = [
  "user:create",
  "user:reset-password",
  "user:reset-2fa",
  "import-legacy",
  "dns:check",
] as const;
type Command = (typeof COMMANDS)[number];

/** Runs one command; returns the process exit code. */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  const [command, ...rest] = argv;
  if (command === undefined || command === "help" || command === "--help" || command === "-h") {
    io.out(USAGE);
    return 0;
  }
  if (!(COMMANDS as readonly string[]).includes(command)) {
    io.err(`Unknown command "${command}".\n\n${USAGE}`);
    return 2;
  }

  let args: CommandArgs;
  try {
    args = parseCommand(command as Command, rest);
  } catch (error) {
    io.err(`${(error as Error).message}\n\n${USAGE}`);
    return 2;
  }

  let db: Database | undefined;
  try {
    const config = loadConfig(io.env, io.readFile);
    const clock = io.clock ?? systemClock;
    // Read the legacy data first, so a wrong path leaves no new, empty database behind.
    const legacy = args.command === "import-legacy" ? readLegacyDatabase(args.path) : null;
    db = Database.open(config.databasePath);
    migrate(db, MIGRATIONS, () => clock.now());
    const repositories = createRepositories(db, clock);
    const passwordHasher = io.passwordHasher ?? createPasswordHasher();
    const newId = createUlidGenerator(() => clock.now(), randomBytes);

    if (args.command === "dns:check") {
      const hetzner =
        io.dnsProviders?.hetzner ??
        (config.hetznerApiToken === undefined
          ? undefined
          : new HetznerCloudProvider({ token: config.hetznerApiToken }));
      if (hetzner === undefined) {
        throw new ValidationError("dns:check needs DDNS_HETZNER_API_TOKEN");
      }
      return await checkDns(
        new DnsSyncService({
          repositories,
          providers: new Map([["hetzner", hetzner]]),
          mode: "live",
          clock,
          newId,
          logger: createLogger("silent"),
        }),
        repositories.domains.list(),
        io.out,
      );
    }

    if (args.command === "import-legacy") {
      const importer = new LegacyImportService({
        repositories,
        passwordHasher,
        clock,
        newId,
        secretBox: config.appSecret === undefined ? null : createSecretBox(config.appSecret),
      });
      const plan = await importer.plan(legacy as NonNullable<typeof legacy>, {
        zones: args.zones,
        provider: args.provider,
      });
      describePlan(plan, io.out);
      if (args.dryRun) {
        io.out("Dry run: nothing was changed.");
        return 0;
      }
      const result = importer.apply(plan);
      io.out(
        `Imported ${result.domainsCreated} new domain(s), ${result.hostsCreated} new and ${result.hostsUpdated} updated host(s), ${result.cnamesCreated} CNAME(s) and ${result.logsImported} update log entries.`,
      );
      return 0;
    }

    const users = new UserService({
      repositories,
      passwordHasher,
      newPassword: io.newPassword ?? (() => generatePassword()),
      clock,
      // The CLI reports to the terminal itself; service logs would only repeat it.
      logger: createLogger("silent"),
    });

    if (args.command === "user:create") {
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
    if (args.command === "user:reset-2fa") {
      new TwoFactorService({
        repositories,
        secretBox: null,
        totp: totpAlgorithm,
        hashRecoveryCode: null,
        passwordHasher,
        clock,
      }).reset(SYSTEM, user.id);
      io.out(`Two-factor sign-in of "${user.username}" turned off; all sessions ended.`);
      return 0;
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
      error instanceof NotFoundError ||
      error instanceof LegacyDatabaseError
    ) {
      io.err(`Error: ${error.message}`);
      return 1;
    }
    throw error;
  } finally {
    db?.close();
  }
}

const CHECK_MARKS = { ok: "=", missing: "+", different: "~", extra: "?" } as const;

/** Prints the comparison with the provider; returns the exit code. */
async function checkDns(
  dnsSync: DnsSyncService,
  domains: readonly ManagedDomain[],
  out: (line: string) => void,
): Promise<number> {
  for (const domain of domains.filter((d) => d.provider !== "hetzner")) {
    out(`! domain ${domain.fqdn} uses the ${domain.provider} provider and is not checked`);
  }
  const report = await dnsSync.compare();
  for (const record of report.records) {
    const mark = CHECK_MARKS[record.status];
    const detail =
      record.status === "ok"
        ? (record.expected as string)
        : record.status === "missing"
          ? `missing, would write ${record.expected}`
          : record.status === "different"
            ? `found ${record.actual}, would write ${record.expected}`
            : `found ${record.actual}, not managed by ddns-manager (left alone)`;
    out(`${mark} ${record.type} ${record.name}: ${detail}`);
  }
  for (const failure of report.failures) {
    out(`! zone ${failure.zone}: ${failure.message}`);
  }
  const matching = report.records.filter((record) => record.status === "ok").length;
  out(
    `${matching} of ${report.records.length} record set(s) match; ${report.failures.length} zone(s) could not be read.`,
  );
  if (report.failures.length > 0) return 1;
  return matching === report.records.length ? 0 : 3;
}

/** One line per planned change, then the notes. */
function describePlan(plan: ImportPlan, out: (line: string) => void): void {
  for (const domain of plan.domains) {
    out(
      `+ domain ${domain.fqdn} (zone ${domain.zone}, provider ${domain.provider}, TTL ${domain.defaultTtl})`,
    );
  }
  for (const host of plan.hosts) {
    if (host.kind === "create") {
      out(`+ host ${host.fqdn} (${host.address?.text ?? "no address"}, TTL ${host.ttl})`);
    } else if (host.kind === "update") {
      const changes = [
        ...(host.address === null ? [] : [`address ${host.address.text}`]),
        ...(host.ttl === null ? [] : [`TTL ${host.ttl}`]),
        ...(host.secretHash === null ? [] : ["password"]),
        ...(host.secretHash === null && host.secretEnc !== null ? ["copy of the password"] : []),
        ...(host.allowPrivateIps === null ? [] : ["allow private addresses"]),
      ];
      out(`~ host ${host.fqdn}: ${changes.join(", ")}`);
    } else {
      out(`= host ${host.fqdn} (unchanged)`);
    }
  }
  for (const cname of plan.cnames) {
    out(`+ CNAME ${cname.fqdn} → ${cname.targetFqdn}`);
  }
  out(`+ ${plan.logs.length} update log entries`);
  for (const note of plan.notes) {
    out(`! ${note}`);
  }
}

type CommandArgs =
  | {
      readonly command: "user:create";
      readonly username: string;
      readonly email: string | undefined;
      readonly admin: boolean;
    }
  | { readonly command: "user:reset-password" | "user:reset-2fa"; readonly username: string }
  | { readonly command: "dns:check" }
  | {
      readonly command: "import-legacy";
      readonly path: string;
      readonly zones: ReadonlyMap<string, string>;
      readonly provider: DnsProviderName;
      readonly dryRun: boolean;
    };

function parseCommand(command: Command, args: readonly string[]): CommandArgs {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options:
      command === "import-legacy"
        ? {
            zone: { type: "string", multiple: true, default: [] },
            provider: { type: "string", default: "hetzner" },
            "dry-run": { type: "boolean", default: false },
          }
        : command === "user:create"
          ? { email: { type: "string" }, admin: { type: "boolean", default: false } }
          : {},
  });
  if (positionals.length > 1) {
    throw new Error(`Unexpected arguments: ${positionals.slice(1).join(" ")}`);
  }
  const [first] = positionals;
  if (command === "dns:check") {
    if (first !== undefined) throw new Error(`Unexpected arguments: ${first}`);
    return { command };
  }
  if (first === undefined) {
    throw new Error(`${command} needs ${command === "import-legacy" ? "a path" : "a username"}.`);
  }
  if (command === "user:reset-password" || command === "user:reset-2fa") {
    return { command, username: first };
  }
  if (command === "user:create") {
    return {
      command,
      username: first,
      email: values["email"] as string | undefined,
      admin: values["admin"] as boolean,
    };
  }
  const provider = values["provider"] as string;
  if (!(DNS_PROVIDER_NAMES as readonly string[]).includes(provider)) {
    throw new Error(`Unknown provider "${provider}" (use ${DNS_PROVIDER_NAMES.join(" or ")}).`);
  }
  const zones = new Map<string, string>();
  for (const option of values["zone"] as unknown as string[]) {
    const match = /^([^=]+)=([^=]+)$/.exec(option);
    if (match === null) {
      throw new Error(`--zone needs <domain>=<zone>, not "${option}".`);
    }
    zones.set((match[1] as string).trim().toLowerCase().replace(/\.$/, ""), match[2] as string);
  }
  return {
    command,
    path: first,
    zones,
    provider: provider as DnsProviderName,
    dryRun: values["dry-run"] as boolean,
  };
}
