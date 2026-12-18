import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import type { Logger } from "./infrastructure/logging/logger.js";
import type { App } from "./web/app.js";

export interface ServerOptions {
  readonly app: App;
  readonly port: number;
  readonly host: string | undefined;
  readonly logger: Logger;
}

export interface RunningServer {
  readonly address: AddressInfo;
  close(): Promise<void>;
}

/** Starts the HTTP server and resolves once it is listening. */
export function startServer({ app, port, host, logger }: ServerOptions): Promise<RunningServer> {
  return new Promise((resolve, reject) => {
    const server = serve({
      fetch: app.fetch,
      port,
      ...(host === undefined ? {} : { hostname: host }),
    });

    server.once("error", reject);
    server.once("listening", () => {
      server.off("error", reject);
      const address = server.address() as AddressInfo;
      logger.info({ address: address.address, port: address.port }, "http server listening");
      resolve({
        address,
        close: () =>
          new Promise<void>((done, fail) => {
            server.close((error) => (error ? fail(error) : done()));
          }),
      });
    });
  });
}

/** The parts of `process` needed for signal handling; injectable for tests. */
export interface SignalSource {
  once(signal: NodeJS.Signals, listener: () => void): unknown;
}

export const SHUTDOWN_SIGNALS: readonly NodeJS.Signals[] = ["SIGTERM", "SIGINT"];

/**
 * Closes the server on the first SIGTERM/SIGINT and reports the exit code
 * (0 on a clean shutdown, 1 otherwise) through `exit`.
 */
export function registerShutdown(
  signals: SignalSource,
  server: Pick<RunningServer, "close">,
  logger: Logger,
  exit: (code: number) => void,
): void {
  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, "shutting down");
    server.close().then(
      () => exit(0),
      (error: unknown) => {
        logger.error({ err: error }, "shutdown failed");
        exit(1);
      },
    );
  };
  for (const signal of SHUTDOWN_SIGNALS) {
    signals.once(signal, () => shutdown(signal));
  }
}
