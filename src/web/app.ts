import { Hono } from "hono";
import type { Logger } from "../infrastructure/logging/logger.js";

/** A dependency the app needs to serve traffic, e.g. the database. */
export interface ReadinessCheck {
  readonly name: string;
  readonly check: () => Promise<void> | void;
}

export interface AppDependencies {
  readonly logger: Logger;
  readonly readinessChecks?: readonly ReadinessCheck[];
  /** Feature routes mounted at the root, e.g. the update API. */
  readonly routes?: readonly Hono[];
}

/** Builds the HTTP application without binding a port, so tests can call `app.request()`. */
export function createApp({ logger, readinessChecks = [], routes = [] }: AppDependencies) {
  const app = new Hono();

  app.get("/healthz", (c) => c.json({ status: "ok" }));

  app.get("/readyz", async (c) => {
    const failed: string[] = [];
    for (const { name, check } of readinessChecks) {
      try {
        await check();
      } catch (error) {
        logger.warn({ err: error, check: name }, "readiness check failed");
        failed.push(name);
      }
    }
    return failed.length === 0
      ? c.json({ status: "ok" })
      : c.json({ status: "unavailable", failed }, 503);
  });

  for (const route of routes) {
    app.route("/", route);
  }

  app.notFound((c) => c.json({ error: "not_found" }, 404));

  app.onError((error, c) => {
    logger.error({ err: error, method: c.req.method, path: c.req.path }, "unhandled error");
    return c.json({ error: "internal_error" }, 500);
  });

  return app;
}

export type App = ReturnType<typeof createApp>;
