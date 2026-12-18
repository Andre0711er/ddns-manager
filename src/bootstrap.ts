import { type Environment, loadConfig, type ReadFile } from "./config.js";
import { createLogger, type Logger } from "./infrastructure/logging/logger.js";
import { type RunningServer, startServer } from "./server.js";
import { readVersion } from "./version.js";
import { createApp } from "./web/app.js";

export interface BootstrapOptions {
  readonly env: Environment;
  readonly readFile?: ReadFile;
  /** Overrides the logger built from the configuration (tests). */
  readonly logger?: Logger;
}

export interface Application {
  readonly server: RunningServer;
  readonly logger: Logger;
}

/** Composition root: wires configuration, logging and HTTP, then starts listening. */
export async function bootstrap({ env, readFile, logger }: BootstrapOptions): Promise<Application> {
  const config = loadConfig(env, readFile);
  const log = logger ?? createLogger(config.logLevel);

  log.info({ version: readVersion(), baseUrl: config.baseUrl.href }, "starting ddns-manager");

  const app = createApp({ logger: log });
  const server = await startServer({ app, port: config.port, host: config.host, logger: log });
  return { server, logger: log };
}
