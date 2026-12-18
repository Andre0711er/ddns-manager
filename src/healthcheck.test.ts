import { describe, expect, it, vi } from "vitest";
import { createTestLogger } from "../test/helpers/logger.js";
import { healthUrl, runHealthcheck } from "./healthcheck.js";
import { startServer } from "./server.js";
import { createApp } from "./web/app.js";

describe("healthUrl", () => {
  it.each([
    [undefined, 8080, "http://127.0.0.1:8080/healthz"],
    ["0.0.0.0", 8080, "http://127.0.0.1:8080/healthz"],
    ["::", 9090, "http://127.0.0.1:9090/healthz"],
    ["::1", 8080, "http://[::1]:8080/healthz"],
    ["10.0.0.5", 8080, "http://10.0.0.5:8080/healthz"],
  ])("host %s, port %i → %s", (host, port, url) => {
    expect(healthUrl({ host, port })).toBe(url);
  });
});

describe("runHealthcheck", () => {
  it("returns 0 against a running server, with the port read from a secret file", async () => {
    const { logger } = createTestLogger();
    const server = await startServer({
      app: createApp({ logger }),
      port: 0,
      host: "127.0.0.1",
      logger,
    });

    try {
      const code = await runHealthcheck(
        { DDNS_HOST: "127.0.0.1", DDNS_PORT_FILE: "/run/secrets/port" },
        fetch,
        () => `${server.address.port}\n`,
      );
      expect(code).toBe(0);
    } finally {
      await server.close();
    }
  });

  it("returns 1 for a non-OK response", async () => {
    const fetchFn = vi.fn(async () => new Response("down", { status: 503 }));

    expect(await runHealthcheck({}, fetchFn)).toBe(1);
    expect(fetchFn).toHaveBeenCalledWith(
      "http://127.0.0.1:8080/healthz",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("returns 1 when the server is unreachable", async () => {
    const fetchFn = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });

    expect(await runHealthcheck({}, fetchFn)).toBe(1);
  });

  it("returns 1 for an invalid configuration", async () => {
    expect(await runHealthcheck({ DDNS_PORT: "nope" })).toBe(1);
  });
});
