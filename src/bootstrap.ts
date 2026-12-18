import { randomBytes } from "node:crypto";
import { AuthService } from "./application/auth-service.js";
import { DnsSyncService } from "./application/dns-sync.js";
import { DomainService } from "./application/domain-service.js";
import { HostService, SECRET_LENGTH } from "./application/host-service.js";
import { PasswordConfirmation } from "./application/password-confirmation.js";
import {
  type Clock,
  type DnsProvider,
  type PasswordHasher,
  systemClock,
  type WebhookQueueItem,
  type WebhookSender,
} from "./application/ports.js";
import { TwoFactorService } from "./application/two-factor-service.js";
import { type UpdateLimits, UpdateService } from "./application/update-service.js";
import { UserService } from "./application/user-service.js";
import { VerificationGate } from "./application/verification-gate.js";
import { WebhookService } from "./application/webhook-service.js";
import { type Environment, loadConfig, type ReadFile } from "./config.js";
import type { DnsProviderName } from "./domain/entities.js";
import { createUlidGenerator } from "./domain/ulid.js";
import { createPasswordHasher } from "./infrastructure/crypto/password.js";
import { createSecretBox } from "./infrastructure/crypto/secret-box.js";
import { generatePassword, tokenService } from "./infrastructure/crypto/tokens.js";
import { createRecoveryCodeHasher, totpAlgorithm } from "./infrastructure/crypto/totp.js";
import { Database } from "./infrastructure/db/database.js";
import { createBackupIfDue, runRetention } from "./infrastructure/db/maintenance.js";
import { MIGRATIONS } from "./infrastructure/db/migrations/index.js";
import { migrate } from "./infrastructure/db/migrator.js";
import { createRepositories, type Repositories } from "./infrastructure/db/repositories/index.js";
import { DryRunProvider } from "./infrastructure/dns/dry-run.js";
import { HetznerCloudProvider } from "./infrastructure/dns/hetzner-cloud.js";
import { createLogger, type Logger } from "./infrastructure/logging/logger.js";
import { HttpWebhookSender } from "./infrastructure/webhooks/http-sender.js";
import { generateWebhookSecret } from "./infrastructure/webhooks/signature.js";
import { startServer } from "./server.js";
import { describeSettings } from "./settings-summary.js";
import { readVersion } from "./version.js";
import { createApp } from "./web/app.js";
import { createAssetRoutes, loadAssets } from "./web/assets.js";
import { createAdminRoutes } from "./web/routes/admin.js";
import { createAuthRoutes } from "./web/routes/auth.js";
import { createManageRoutes } from "./web/routes/manage.js";
import { createUpdateRoutes } from "./web/routes/update.js";
import { createUi } from "./web/ui.js";
import { OutboxDispatcher } from "./worker/outbox-dispatcher.js";
import { QueueRunner } from "./worker/queue-runner.js";
import { type PeriodicJob, schedulePeriodic } from "./worker/scheduler.js";

const HOUR_MS = 3_600_000;
export const RETENTION_INTERVAL_MS = 6 * HOUR_MS;
/** A backup is taken when the newest one is older than this; checked at startup and hourly. */
export const BACKUP_MIN_AGE_MS = 24 * HOUR_MS;
export const BACKUP_CHECK_INTERVAL_MS = HOUR_MS;
export const SESSION_PURGE_INTERVAL_MS = HOUR_MS;

export interface BootstrapOptions {
  readonly env: Environment;
  readonly readFile?: ReadFile;
  /** Overrides the logger built from the configuration (tests). */
  readonly logger?: Logger;
  readonly clock?: Clock;
  /** Overrides the Argon2id hasher (tests use cheap parameters). */
  readonly passwordHasher?: PasswordHasher;
  readonly updateLimits?: Partial<UpdateLimits>;
  /** Replaces DNS providers (tests); the others are built from the configuration. */
  readonly dnsProviders?: Partial<Record<DnsProviderName, DnsProvider>>;
  /** Replaces the HTTP webhook sender (tests). */
  readonly webhookSender?: WebhookSender;
}

export interface Application {
  readonly logger: Logger;
  readonly repositories: Repositories;
  readonly webhooks: WebhookService;
  readonly hosts: HostService;
  readonly domains: DomainService;
  readonly users: UserService;
  readonly auth: AuthService;
  readonly address: { readonly address: string; readonly port: number };
  /** Stops the jobs, closes the HTTP server and then the database. */
  close(): Promise<void>;
}

/** Composition root: wires configuration, logging, database and HTTP, then starts listening. */
export async function bootstrap({
  env,
  readFile,
  logger,
  clock = systemClock,
  passwordHasher = createPasswordHasher(),
  updateLimits,
  dnsProviders = {},
  webhookSender,
}: BootstrapOptions): Promise<Application> {
  const config = loadConfig(env, readFile);
  const log = logger ?? createLogger(config.logLevel);
  log.info({ version: readVersion(), baseUrl: config.baseUrl.href }, "starting ddns-manager");

  const db = Database.open(config.databasePath);
  const jobs: PeriodicJob[] = [];
  let dispatcher: OutboxDispatcher | undefined;
  let webhookRunner: QueueRunner<WebhookQueueItem> | undefined;
  const stopWorkers = async () => {
    await Promise.all([
      dispatcher?.stop(),
      webhookRunner?.stop(),
      ...jobs.map((job) => job.stop()),
    ]);
  };
  try {
    const applied = migrate(db, MIGRATIONS, () => clock.now());
    log.info(
      { path: config.databasePath, applied: applied.map((m) => `${m.id}-${m.name}`) },
      "database ready",
    );
    const repositories = createRepositories(db, clock, {
      onEventAppended: () => dispatcher?.notify(),
    });
    const newId = createUlidGenerator(() => clock.now(), randomBytes);

    jobs.push(
      schedulePeriodic({
        name: "retention",
        intervalMs: RETENTION_INTERVAL_MS,
        logger: log,
        run: () =>
          runRetention(db, repositories, clock, {
            updateLogDays: config.logRetentionDays,
            processedEventDays: config.logRetentionDays,
          }),
      }),
    );
    if (config.backupKeep > 0) {
      jobs.push(
        schedulePeriodic({
          name: "backup",
          intervalMs: BACKUP_CHECK_INTERVAL_MS,
          logger: log,
          run: () =>
            createBackupIfDue(db, clock, {
              directory: config.backupDir,
              keep: config.backupKeep,
              minAgeMs: BACKUP_MIN_AGE_MS,
            }),
        }),
      );
    }

    const providers = createProviders(config, log, dnsProviders);
    log.info(
      { mode: config.providerMode, providers: [...providers.keys()] },
      config.providerMode === "dry-run"
        ? "dns providers ready (dry run: changes are only logged)"
        : "dns providers ready",
    );
    const dnsSync = new DnsSyncService({
      repositories,
      providers,
      mode: config.providerMode,
      clock,
      newId,
      logger: log,
    });
    if (config.appSecret === undefined) {
      log.warn("DDNS_APP_SECRET is not set: webhooks cannot be created or delivered");
    }
    // Webhook signing secrets, TOTP secrets and copies of update secrets are encrypted with the app secret.
    const secretBox = config.appSecret === undefined ? null : createSecretBox(config.appSecret);
    const webhooks = new WebhookService({
      repositories,
      sender:
        webhookSender ??
        new HttpWebhookSender({
          allowedTargets: config.webhookAllowedTargets,
          userAgent: `ddns-manager/${readVersion()}`,
        }),
      secretBox,
      newSecret: () => generateWebhookSecret(),
      clock,
      newId,
      logger: log,
      onQueued: () => webhookRunner?.notify(),
    });
    webhookRunner = new QueueRunner({
      name: "webhook delivery",
      fetchDue: (limit) => repositories.webhookQueue.findDue(limit),
      process: (item, signal) => webhooks.deliverQueued(item, signal),
      logger: log,
    });
    webhookRunner.start();
    dispatcher = new OutboxDispatcher({
      repositories,
      handlers: [dnsSync.handler(), webhooks.handler()],
      clock,
      logger: log,
    });
    dispatcher.start();
    if (config.reconcileIntervalMs > 0) {
      jobs.push(
        schedulePeriodic({
          name: "reconcile",
          intervalMs: config.reconcileIntervalMs,
          logger: log,
          run: (signal) => dnsSync.reconcile(signal),
        }),
      );
    }

    // One gate for the web login and the update API: both run Argon2id on the same thread pool.
    const verificationGate = new VerificationGate();
    const twoFactor = new TwoFactorService({
      repositories,
      secretBox,
      totp: totpAlgorithm,
      hashRecoveryCode:
        config.appSecret === undefined ? null : createRecoveryCodeHasher(config.appSecret),
      passwordHasher,
      clock,
      verificationGate,
    });
    const auth = new AuthService({
      repositories,
      passwordHasher,
      verificationGate,
      secondFactor: twoFactor,
      tokens: tokenService,
      clock,
      logger: log,
      sessions: { idleTimeoutMs: config.sessionIdleTimeoutMs, maxAgeMs: config.sessionMaxAgeMs },
    });
    const users = new UserService({
      repositories,
      passwordHasher,
      newPassword: () => generatePassword(),
      clock,
      logger: log,
    });
    if (config.initialAdmin !== undefined) {
      await users.createInitialAdmin(config.initialAdmin.username, config.initialAdmin.password);
    } else if (repositories.users.count() === 0) {
      log.warn(
        "no users exist: create an administrator with `node dist/cli/main.js user:create <name> --admin` or DDNS_INITIAL_ADMIN_USERNAME/DDNS_INITIAL_ADMIN_PASSWORD",
      );
    }
    jobs.push(
      schedulePeriodic({
        name: "sessions",
        intervalMs: SESSION_PURGE_INTERVAL_MS,
        logger: log,
        run: () => auth.purgeExpiredSessions(),
      }),
    );

    const updateService = new UpdateService({
      repositories,
      passwordHasher,
      verificationGate,
      clock,
      newId,
      style: config.updateResponseStyle,
      ...(updateLimits === undefined ? {} : { limits: updateLimits }),
    });
    const hosts = new HostService({
      repositories,
      passwordHasher,
      newSecret: () => generatePassword(SECRET_LENGTH),
      clock,
      newId,
      secretBox,
      passwordConfirmation: new PasswordConfirmation({ passwordHasher, clock, verificationGate }),
    });
    const domains = new DomainService({ repositories, clock, newId });
    const secureCookies = config.baseUrl.protocol === "https:";
    const assets = loadAssets();
    const ui = createUi({
      auth,
      assets,
      origin: config.baseUrl.origin,
      trustedProxies: config.trustedProxies,
      secureCookies,
    });
    const app = createApp({
      logger: log,
      readinessChecks: [{ name: "database", check: () => void db.get("SELECT 1") }],
      routes: [
        createUpdateRoutes({
          service: updateService,
          style: config.updateResponseStyle,
          trustedProxies: config.trustedProxies,
          allowQueryCredentials: config.allowQueryCredentials,
        }),
        createAssetRoutes(assets),
        createAuthRoutes({
          auth,
          ui,
          secureCookies,
          sessionMaxAgeMs: config.sessionMaxAgeMs,
        }),
        createManageRoutes({
          ui,
          auth,
          users,
          webhooks,
          twoFactor,
          settings: describeSettings(config, [...providers.keys()]),
        }),
        createAdminRoutes({
          ui,
          hosts,
          domains,
          users,
          baseUrl: config.baseUrl.href,
        }),
      ],
    });
    const server = await startServer({ app, port: config.port, host: config.host, logger: log });

    let closing: Promise<void> | null = null;
    return {
      logger: log,
      repositories,
      webhooks,
      users,
      auth,
      hosts,
      domains,
      address: server.address,
      // Idempotent: a second call (e.g. a second signal) waits for the first one.
      close: () => {
        closing ??= (async () => {
          try {
            await Promise.all([server.close(), stopWorkers()]);
          } finally {
            db.close();
          }
        })();
        return closing;
      },
    };
  } catch (error) {
    await stopWorkers();
    db.close();
    throw error;
  }
}

/**
 * The providers in use: in dry-run mode only the dry-run provider, otherwise
 * also Hetzner when a token is configured.
 */
function createProviders(
  config: ReturnType<typeof loadConfig>,
  logger: Logger,
  overrides: Partial<Record<DnsProviderName, DnsProvider>>,
): Map<DnsProviderName, DnsProvider> {
  const providers = new Map<DnsProviderName, DnsProvider>([
    ["dry-run", overrides["dry-run"] ?? new DryRunProvider(logger)],
  ]);
  if (config.providerMode === "live") {
    const hetzner =
      overrides.hetzner ??
      (config.hetznerApiToken === undefined
        ? undefined
        : new HetznerCloudProvider({ token: config.hetznerApiToken }));
    if (hetzner === undefined) {
      logger.warn("DDNS_HETZNER_API_TOKEN is not set: domains using Hetzner will not be synced");
    } else {
      providers.set("hetzner", hetzner);
    }
  }
  return providers;
}
