import { readFileSync } from "node:fs";
import { z } from "zod";
import type { ResponseStyle } from "./domain/dyndns.js";
import { type Cidr, parseCidr } from "./domain/ip.js";

/** Raw environment, e.g. `process.env`. */
export type Environment = Readonly<Record<string, string | undefined>>;

/** Reads a secret file; injectable for tests. */
export type ReadFile = (path: string) => string;

export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

const FILE_SUFFIX = "_FILE";
/** Only our own variables are resolved, never foreign ones such as `SSL_CERT_FILE`. */
const VARIABLE_PREFIX = "DDNS_";

const envSchema = z.object({
  DDNS_PORT: z.coerce.number().int().min(0).max(65_535).default(8080),
  DDNS_HOST: z.string().min(1).optional(),
  DDNS_BASE_URL: z.url({ protocol: /^https?$/ }).default("http://localhost:8080"),
  DDNS_LOG_LEVEL: z.enum(LOG_LEVELS).default("info"),
  DDNS_DATABASE_PATH: z.string().min(1).default("data/ddns-manager.db"),
  DDNS_LOG_RETENTION_DAYS: z.coerce.number().int().min(1).default(90),
  DDNS_BACKUP_DIR: z.string().min(1).default("data/backups"),
  DDNS_BACKUP_KEEP: z.coerce.number().int().min(0).default(7),
  DDNS_TRUSTED_PROXIES: z
    .string()
    .default("")
    .transform((value, ctx) => {
      const cidrs: Cidr[] = [];
      for (const entry of value
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part !== "")) {
        const cidr = parseCidr(entry);
        if (cidr === null) {
          ctx.addIssue({
            code: "custom",
            message: `"${entry}" is not an IP address or CIDR range`,
          });
        } else {
          cidrs.push(cidr);
        }
      }
      return cidrs;
    }),
  DDNS_UPDATE_RESPONSE_STYLE: z.enum(["dyndns2", "legacy"]).default("dyndns2"),
  DDNS_ALLOW_QUERY_CREDENTIALS: z.stringbool().default(false),
});

export interface Config {
  readonly port: number;
  /** Listen address; `undefined` lets Node.js pick (dual-stack `::` where available). */
  readonly host: string | undefined;
  readonly baseUrl: URL;
  readonly logLevel: LogLevel;
  readonly databasePath: string;
  /** Days to keep the update log and processed events. */
  readonly logRetentionDays: number;
  readonly backupDir: string;
  /** Number of daily backups to keep; 0 disables backups. */
  readonly backupKeep: number;
  /** Peers whose `X-Forwarded-For` header is trusted (the reverse proxy). */
  readonly trustedProxies: readonly Cidr[];
  readonly updateResponseStyle: ResponseStyle;
  readonly allowQueryCredentials: boolean;
}

export class ConfigError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid configuration:\n${issues.map((issue) => `  - ${issue}`).join("\n")}`);
    this.name = "ConfigError";
    this.issues = issues;
  }
}

const defaultReadFile: ReadFile = (path) => readFileSync(path, "utf8");

/**
 * Replaces every `DDNS_NAME_FILE` variable with `DDNS_NAME`, read from the referenced
 * file (Docker secrets). Other `*_FILE` variables are left untouched. A single
 * trailing newline is stripped. Setting both `DDNS_NAME` and `DDNS_NAME_FILE` is an
 * error, so a stale value can never silently win.
 */
export function resolveFileVariables(env: Environment, readFile: ReadFile = defaultReadFile) {
  const resolved: Record<string, string | undefined> = { ...env };
  const issues: string[] = [];

  for (const [key, path] of Object.entries(env)) {
    const isOwnFileVariable =
      key.startsWith(VARIABLE_PREFIX) &&
      key.endsWith(FILE_SUFFIX) &&
      key.length > VARIABLE_PREFIX.length + FILE_SUFFIX.length;
    if (!isOwnFileVariable || path === undefined) {
      continue;
    }
    const target = key.slice(0, -FILE_SUFFIX.length);
    delete resolved[key];

    if (env[target] !== undefined) {
      issues.push(`${target}: set either ${target} or ${key}, not both`);
      continue;
    }
    try {
      resolved[target] = readFile(path).replace(/\r?\n$/, "");
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      issues.push(`${key}: cannot read "${path}" (${reason})`);
    }
  }

  if (issues.length > 0) {
    throw new ConfigError(issues);
  }
  return resolved;
}

/** Parses and validates the configuration; throws {@link ConfigError} listing every problem. */
export function loadConfig(env: Environment, readFile: ReadFile = defaultReadFile): Config {
  const result = envSchema.safeParse(resolveFileVariables(env, readFile));
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`),
    );
  }

  const values = result.data;
  return {
    port: values.DDNS_PORT,
    host: values.DDNS_HOST,
    baseUrl: new URL(values.DDNS_BASE_URL),
    logLevel: values.DDNS_LOG_LEVEL,
    databasePath: values.DDNS_DATABASE_PATH,
    logRetentionDays: values.DDNS_LOG_RETENTION_DAYS,
    backupDir: values.DDNS_BACKUP_DIR,
    backupKeep: values.DDNS_BACKUP_KEEP,
    trustedProxies: values.DDNS_TRUSTED_PROXIES,
    updateResponseStyle: values.DDNS_UPDATE_RESPONSE_STYLE,
    allowQueryCredentials: values.DDNS_ALLOW_QUERY_CREDENTIALS,
  };
}
