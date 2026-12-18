import { randomBytes } from "node:crypto";
import { type Clock, type PasswordHasher, systemClock } from "./application/ports.js";
import { type UpdateLimits, UpdateService } from "./application/update-service.js";
import { type Environment, loadConfig, type ReadFile } from "./config.js";
import { createUlidGenerator } from "./domain/ulid.js";
import { createPasswordHasher } from "./infrastructure/crypto/password.js";
import { Database } from "./infrastructure/db/database.js";
import { createBackupIfDue, runRetention } from "./infrastructure/db/maintenance.js";
import { MIGRATIONS } from "./infrastructure/db/migrations/index.js";
import { migrate } from "./infrastructure/db/migrator.js";
import { createRepositories, type Repositories } from "./infrastructure/db/repositories/index.js";
import { createLogger, type Logger } from "./infrastructure/logging/logger.js";
import { startServer } from "./server.js";
import { readVersion } from "./version.js";
import { createApp } from "./web/app.js";
import { createUpdateRoutes } from "./web/routes/update.js";
import { type PeriodicJob, schedulePeriodic } from "./worker/scheduler.js";

const HOUR_MS = 3_600_000;
export const RETENTION_INTERVAL_MS = 6 * HOUR_MS;
/** A backup is taken when the newest one is older than this; checked at startup and hourly. */
export const BACKUP_MIN_AGE_MS = 24 * HOUR_MS;
export const BACKUP_CHECK_INTERVAL_MS = HOUR_MS;

export interface BootstrapOptions {
  readonly env: Environment;
  readonly readFile?: ReadFile;
  /** Overrides the logger built from the configuration (tests). */
  readonly logger?: Logger;
  readonly clock?: Clock;
  /** Overrides the Argon2id hasher (tests use cheap parameters). */
  readonly passwordHasher?: PasswordHasher;
  readonly updateLimits?: Partial<UpdateLimits>;
}

export interface Application {
  readonly logger: Logger;
  readonly repositories: Repositories;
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
}: BootstrapOptions): Promise<Application> {
  const config = loadConfig(env, readFile);
  const log = logger ?? createLogger(config.logLevel);
  log.info({ version: readVersion(), baseUrl: config.baseUrl.href }, "starting ddns-manager");

  const db = Database.open(config.databasePath);
  const jobs: PeriodicJob[] = [];
  try {
    const applied = migrate(db, MIGRATIONS, () => clock.now());
    log.info(
      { path: config.databasePath, applied: applied.map((m) => `${m.id}-${m.name}`) },
      "database ready",
    );
    const repositories = createRepositories(db, clock);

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

    const updateService = new UpdateService({
      repositories,
      passwordHasher,
      clock,
      newId: createUlidGenerator(() => clock.now(), randomBytes),
      style: config.updateResponseStyle,
      ...(updateLimits === undefined ? {} : { limits: updateLimits }),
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
      ],
    });
    const server = await startServer({ app, port: config.port, host: config.host, logger: log });

    let closing: Promise<void> | null = null;
    return {
      logger: log,
      repositories,
      address: server.address,
      // Idempotent: a second call (e.g. a second signal) waits for the first one.
      close: () => {
        closing ??= (async () => {
          for (const job of jobs) job.stop();
          try {
            await server.close();
          } finally {
            db.close();
          }
        })();
        return closing;
      },
    };
  } catch (error) {
    for (const job of jobs) job.stop();
    db.close();
    throw error;
  }
}
