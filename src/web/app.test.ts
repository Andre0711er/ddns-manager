import { describe, expect, it } from "vitest";
import { createTestLogger } from "../../test/helpers/logger.js";
import { createApp, SECURITY_HEADERS } from "./app.js";

describe("createApp", () => {
  it("answers GET /healthz with ok", async () => {
    const { logger } = createTestLogger();
    const res = await createApp({ logger }).request("/healthz");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("is ready when there are no readiness checks", async () => {
    const { logger } = createTestLogger();
    const res = await createApp({ logger }).request("/readyz");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("runs sync and async readiness checks", async () => {
    const { logger } = createTestLogger();
    const calls: string[] = [];
    const app = createApp({
      logger,
      readinessChecks: [
        { name: "sync", check: () => void calls.push("sync") },
        { name: "async", check: async () => void calls.push("async") },
      ],
    });

    const res = await app.request("/readyz");

    expect(res.status).toBe(200);
    expect(calls).toEqual(["sync", "async"]);
  });

  it("reports 503 with every failed check and logs each failure", async () => {
    const { logger, entries } = createTestLogger();
    const app = createApp({
      logger,
      readinessChecks: [
        { name: "database", check: () => Promise.reject(new Error("locked")) },
        { name: "ok", check: () => undefined },
        {
          name: "provider",
          check: () => {
            throw new Error("down");
          },
        },
      ],
    });

    const res = await app.request("/readyz");

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: "unavailable", failed: ["database", "provider"] });
    expect(entries.filter((entry) => entry.msg === "readiness check failed")).toEqual([
      expect.objectContaining({ level: "warn", check: "database" }),
      expect.objectContaining({ level: "warn", check: "provider" }),
    ]);
  });

  it("returns a JSON 404 for unknown routes", async () => {
    const { logger } = createTestLogger();
    const res = await createApp({ logger }).request("/does-not-exist");

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });

  it("returns a generic 500 and logs unhandled errors", async () => {
    const { logger, entries } = createTestLogger();
    const app = createApp({ logger });
    app.get("/boom", () => {
      throw new Error("kaputt");
    });

    const res = await app.request("/boom");

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal_error" });
    expect(entries).toContainEqual(
      expect.objectContaining({
        level: "error",
        msg: "unhandled error",
        method: "GET",
        path: "/boom",
      }),
    );
  });

  it("sends the security headers with every response", async () => {
    const { logger } = createTestLogger();
    const app = createApp({ logger });

    for (const path of ["/healthz", "/missing"]) {
      const res = await app.request(path);
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        expect(res.headers.get(name)).toBe(value);
      }
    }
    expect(SECURITY_HEADERS["Content-Security-Policy"]).toContain("frame-ancestors 'none'");
  });

  it("answers unknown paths with a page for browsers and JSON for everyone else", async () => {
    const { logger } = createTestLogger();
    const app = createApp({ logger });

    const page = await app.request("/nothing", {
      headers: { accept: "text/html,application/xhtml+xml" },
    });
    expect(page.status).toBe(404);
    expect(await page.text()).toContain("<h1>Not found</h1>");

    const json = await app.request("/nothing");
    expect(await json.json()).toEqual({ error: "not_found" });
  });
});
