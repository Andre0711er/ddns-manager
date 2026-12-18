import { readFileSync } from "node:fs";
import { z } from "zod";
import type { ProviderMode } from "./application/dns-sync.js";
import type { ResponseStyle } from "./domain/dyndns.js";
import { type Cidr, parseCidr } from "./domain/ip.js";
import { MIN_APP_SECRET_LENGTH } from "./infrastructure/crypto/secret-box.js";

/** Raw environment, e.g. `process.env`. */
export type Environment = Readonly<Record<string, string | undefined>>;

/** Reads a secret file; injectable for tests. */
export type ReadFile = (path: string) => string;

export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

const FILE_SUFFIX = "_FILE";
/** Only our own variables are resolved, never foreign ones such as `SSL_CERT_FILE`. */
const VARIABLE_PREFIX = "DDNS_";

const DURATION_UNITS_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** Timers cannot wait longer than 2^31-1 ms; Node.js turns longer delays into 1 ms. */
const MAX_DURATION_MS = 7 * DURATION_UNITS_MS.d;

/** A duration such as `90s`, `15m`, `1h` or `1d` (at most 7 days); `0` means off. Returns milliseconds. */
const duration = (minMs: number) =>
  z.string().transform((value, ctx) => {
    if (value.trim() === "0") {
      return 0;
    }
    const match = /^\s*(\d+)\s*([smhd])\s*$/.exec(value);
    const ms =
      match === null
        ? Number.NaN
        : Number(match[1]) * DURATION_UNITS_MS[match[2] as keyof typeof DURATION_UNITS_MS];
    if (Number.isNaN(ms) || ms < minMs || ms > MAX_DURATION_MS) {
      ctx.addIssue({
        code: "custom",
        message: `"${value}" is not a duration between ${minMs / 1000}s and 7d (e.g. 30m, 1h) or 0`,
      });
      return z.NEVER;
    }
    return ms;
  });

/** Comma-separated IP addresses and CIDR ranges. */
const cidrList = z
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
        ctx.addIssue({ code: "custom", message: `"${entry}" is not an IP address or CIDR range` });
      } else {
        cidrs.push(cidr);
      }
    }
    return cidrs;
  });

const envSchema = z.object({
  DDNS_PORT: z.coerce.number().int().min(0).max(65_535).default(8080),
  DDNS_HOST: z.string().min(1).optional(),
  DDNS_BASE_URL: z.url({ protocol: /^https?$/ }).default("http://localhost:8080"),
  DDNS_LOG_LEVEL: z.enum(LOG_LEVELS).default("info"),
  DDNS_DATABASE_PATH: z.string().min(1).default("data/ddns-manager.db"),
  DDNS_LOG_RETENTION_DAYS: z.coerce.number().int().min(1).default(90),
  DDNS_BACKUP_DIR: z.string().min(1).default("data/backups"),
  DDNS_BACKUP_KEEP: z.coerce.number().int().min(0).default(7),
  DDNS_TRUSTED_PROXIES: cidrList,
  DDNS_UPDATE_RESPONSE_STYLE: z.enum(["dyndns2", "legacy"]).default("dyndns2"),
  DDNS_ALLOW_QUERY_CREDENTIALS: z.stringbool().default(false),
  DDNS_PROVIDER_MODE: z.enum(["live", "dry-run"]).default("live"),
  DDNS_HETZNER_API_TOKEN: z.string().trim().min(1).optional(),
  DDNS_RECONCILE_INTERVAL: duration(60_000).prefault("1h"),
  DDNS_APP_SECRET: z
    .string()
    .min(MIN_APP_SECRET_LENGTH, `must have at least ${MIN_APP_SECRET_LENGTH} characters`)
    .optional(),
  DDNS_WEBHOOK_ALLOWED_TARGETS: cidrList,
  DDNS_SESSION_IDLE_TIMEOUT: duration(60_000).prefault("30m"),
  DDNS_SESSION_MAX_AGE: duration(60_000).prefault("12h"),
  DDNS_INITIAL_ADMIN_USERNAME: z.string().trim().min(1).optional(),
  DDNS_INITIAL_ADMIN_PASSWORD: z.string().min(1).optional(),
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
  /** `dry-run` only logs DNS changes (shadow operation). */
  readonly providerMode: ProviderMode;
  /** Hetzner Cloud API token; without it, domains using Hetzner cannot be synced. */
  readonly hetznerApiToken: string | undefined;
  /** Interval of the drift check in ms; 0 turns it off. */
  readonly reconcileIntervalMs: number;
  /** Key material for encrypting stored secrets; without it, webhooks cannot be used. */
  readonly appSecret: string | undefined;
  /** Webhook targets that may be private or use plain HTTP (e.g. an internal n8n). */
  readonly webhookAllowedTargets: readonly Cidr[];
  /** A web session ends after this long without a request (ms). */
  readonly sessionIdleTimeoutMs: number;
  /** A web session ends this long after the login (ms). */
  readonly sessionMaxAgeMs: number;
  /** Creates this administrator on a start without any users; the password must be changed at the first login. */
  readonly initialAdmin: { readonly username: string; readonly password: string } | undefined;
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
  const issues: string[] = [];
  if (
    (values.DDNS_INITIAL_ADMIN_USERNAME === undefined) !==
    (values.DDNS_INITIAL_ADMIN_PASSWORD === undefined)
  ) {
    issues.push("DDNS_INITIAL_ADMIN_USERNAME and DDNS_INITIAL_ADMIN_PASSWORD must be set together");
  }
  if (values.DDNS_SESSION_IDLE_TIMEOUT === 0 || values.DDNS_SESSION_MAX_AGE === 0) {
    issues.push("DDNS_SESSION_IDLE_TIMEOUT and DDNS_SESSION_MAX_AGE cannot be turned off");
  } else if (values.DDNS_SESSION_IDLE_TIMEOUT > values.DDNS_SESSION_MAX_AGE) {
    issues.push("DDNS_SESSION_IDLE_TIMEOUT must not be longer than DDNS_SESSION_MAX_AGE");
  }
  if (issues.length > 0) {
    throw new ConfigError(issues);
  }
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
    providerMode: values.DDNS_PROVIDER_MODE,
    hetznerApiToken: values.DDNS_HETZNER_API_TOKEN,
    reconcileIntervalMs: values.DDNS_RECONCILE_INTERVAL,
    appSecret: values.DDNS_APP_SECRET,
    webhookAllowedTargets: values.DDNS_WEBHOOK_ALLOWED_TARGETS,
    sessionIdleTimeoutMs: values.DDNS_SESSION_IDLE_TIMEOUT,
    sessionMaxAgeMs: values.DDNS_SESSION_MAX_AGE,
    initialAdmin:
      values.DDNS_INITIAL_ADMIN_USERNAME === undefined ||
      values.DDNS_INITIAL_ADMIN_PASSWORD === undefined
        ? undefined
        : {
            username: values.DDNS_INITIAL_ADMIN_USERNAME,
            password: values.DDNS_INITIAL_ADMIN_PASSWORD,
          },
  };
}
