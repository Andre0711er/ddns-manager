import { Hono } from "hono";
import type { Logger } from "../infrastructure/logging/logger.js";

/**
 * Sent with every response. The strict CSP allows no inline scripts or styles;
 * HSTS is set by the reverse proxy.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy":
    "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

/** For browsers: a plain page instead of JSON (no stylesheet, so it needs nothing else). */
const NOT_FOUND_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Not found · ddns-manager</title></head>
<body><h1>Not found</h1><p>This page does not exist. <a href="/">Back to the start page</a></p></body></html>`;

/** A dependency the app needs to serve traffic, e.g. the database. */
export interface ReadinessCheck {
  readonly name: string;
  readonly check: () => Promise<void> | void;
}

export interface AppDependencies {
  readonly logger: Logger;
  readonly readinessChecks?: readonly ReadinessCheck[];
  /** Feature routes mounted at the root, e.g. the update API. */
  // biome-ignore lint/suspicious/noExplicitAny: sub-apps have their own variable types
  readonly routes?: readonly Hono<any>[];
}

/** Builds the HTTP application without binding a port, so tests can call `app.request()`. */
export function createApp({ logger, readinessChecks = [], routes = [] }: AppDependencies) {
  const app = new Hono();

  app.use("*", async (c, next) => {
    await next();
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      c.header(name, value);
    }
  });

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

  app.notFound((c) =>
    (c.req.header("accept") ?? "").includes("text/html")
      ? c.html(NOT_FOUND_PAGE, 404)
      : c.json({ error: "not_found" }, 404),
  );

  app.onError((error, c) => {
    logger.error({ err: error, method: c.req.method, path: c.req.path }, "unhandled error");
    return c.json({ error: "internal_error" }, 500);
  });

  return app;
}

export type App = ReturnType<typeof createApp>;
