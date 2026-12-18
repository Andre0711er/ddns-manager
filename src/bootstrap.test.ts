import { describe, expect, it } from "vitest";
import { createTestLogger } from "../test/helpers/logger.js";
import { bootstrap } from "./bootstrap.js";
import { ConfigError } from "./config.js";

describe("bootstrap", () => {
  it("starts the application from the environment", async () => {
    const { logger, entries } = createTestLogger();

    const app = await bootstrap({
      env: { DDNS_PORT: "0", DDNS_HOST: "127.0.0.1", DDNS_BASE_URL: "https://dyndns.example.com" },
      logger,
    });

    try {
      const res = await fetch(`http://127.0.0.1:${app.server.address.port}/healthz`);
      expect(res.status).toBe(200);
      expect(app.logger).toBe(logger);
      expect(entries).toContainEqual(
        expect.objectContaining({
          msg: "starting ddns-manager",
          baseUrl: "https://dyndns.example.com/",
        }),
      );
    } finally {
      await app.server.close();
    }
  });

  it("builds its own logger from the configured level", async () => {
    const app = await bootstrap({
      env: { DDNS_PORT: "0", DDNS_HOST: "127.0.0.1", DDNS_LOG_LEVEL: "silent" },
    });

    await app.server.close();
    expect(app.logger.level).toBe("silent");
  });

  it("passes the file reader on to the configuration", async () => {
    const { logger } = createTestLogger();

    const app = await bootstrap({
      env: { DDNS_PORT: "0", DDNS_HOST_FILE: "/run/secrets/host" },
      readFile: () => "127.0.0.1\n",
      logger,
    });

    await app.server.close();
    expect(app.server.address.address).toBe("127.0.0.1");
  });

  it("fails fast on invalid configuration", async () => {
    await expect(bootstrap({ env: { DDNS_PORT: "nope" } })).rejects.toBeInstanceOf(ConfigError);
  });
});
