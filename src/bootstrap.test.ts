import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFakeClock } from "../test/helpers/clock.js";
import { fastHasher } from "../test/helpers/hasher.js";
import { createTestLogger } from "../test/helpers/logger.js";
import { bootstrap } from "./bootstrap.js";
import { ConfigError } from "./config.js";
import { Database } from "./infrastructure/db/database.js";

function dataDir(): string {
  return mkdtempSync(join(tmpdir(), "ddns-bootstrap-"));
}

const baseEnv = (dir: string) => ({
  DDNS_PORT: "0",
  DDNS_HOST: "127.0.0.1",
  DDNS_DATABASE_PATH: join(dir, "db", "ddns.db"),
  DDNS_BACKUP_DIR: join(dir, "backups"),
});

describe("bootstrap", () => {
  it("migrates the database, serves HTTP and closes everything", async () => {
    const { logger, entries } = createTestLogger();
    const dir = dataDir();

    const app = await bootstrap({
      env: { ...baseEnv(dir), DDNS_BASE_URL: "https://dyndns.example.com" },
      logger,
      clock: createFakeClock(),
    });

    try {
      const base = `http://127.0.0.1:${app.address.port}`;
      expect((await fetch(`${base}/healthz`)).status).toBe(200);
      expect(await (await fetch(`${base}/readyz`)).json()).toEqual({ status: "ok" });
      expect(app.repositories.domains.list()).toEqual([]);
      expect(app.logger).toBe(logger);
      expect(entries).toContainEqual(
        expect.objectContaining({
          msg: "starting ddns-manager",
          baseUrl: "https://dyndns.example.com/",
        }),
      );
      expect(entries).toContainEqual(
        expect.objectContaining({ msg: "database ready", applied: ["1-initial"] }),
      );
      await expect
        .poll(() => existsSync(join(dir, "backups")) && readdirSync(join(dir, "backups")))
        .toEqual(["ddns-manager-20261218T090000Z.db"]);
    } finally {
      await app.close();
    }
    expect(() => app.repositories.domains.list()).toThrow(/not open/);
  });

  it("serves the update API end to end", async () => {
    const { logger } = createTestLogger();
    const app = await bootstrap({
      env: { ...baseEnv(dataDir()), DDNS_BACKUP_KEEP: "0", DDNS_TRUSTED_PROXIES: "127.0.0.1" },
      logger,
      passwordHasher: fastHasher,
      updateLimits: {
        authFailures: { limit: 10, windowMs: 60_000 },
        hostRequests: { limit: 1, windowMs: 60_000 },
      },
    });

    try {
      const domain = app.repositories.domains.create({
        fqdn: "dyndns.example.com",
        provider: "hetzner",
        zone: "example.com",
        defaultTtl: 60,
        allowWildcard: false,
      });
      app.repositories.hosts.create({
        domainId: domain.id,
        hostname: "home",
        ttl: 60,
        updateUsername: "home-user",
        updateSecretHash: await fastHasher.hash("s3cret"),
      });
      const update = () =>
        fetch(`http://127.0.0.1:${app.address.port}/nic/update?hostname=home.dyndns.example.com`, {
          headers: {
            authorization: `Basic ${Buffer.from("home-user:s3cret").toString("base64")}`,
            "x-forwarded-for": "9.9.9.9",
          },
        });

      expect(await (await update()).text()).toBe("good 9.9.9.9\n");
      expect(app.repositories.outbox.findDue(10)).toHaveLength(1);
      const limited = await update();
      expect([limited.status, limited.headers.get("retry-after")]).toEqual([429, "60"]);
    } finally {
      await app.close();
    }
  });

  it("keeps the data across restarts and does not migrate twice", async () => {
    const { logger, entries } = createTestLogger();
    const dir = dataDir();
    const first = await bootstrap({ env: { ...baseEnv(dir), DDNS_BACKUP_KEEP: "0" }, logger });
    first.repositories.settings.set("marker", "1");
    await first.close();

    const second = await bootstrap({ env: { ...baseEnv(dir), DDNS_BACKUP_KEEP: "0" }, logger });
    try {
      expect(second.repositories.settings.get("marker")).toBe("1");
      expect(entries.filter((e) => e.msg === "database ready").map((e) => e["applied"])).toEqual([
        ["1-initial"],
        [],
      ]);
      expect(existsSync(join(dir, "backups"))).toBe(false);
    } finally {
      await second.close();
    }
  });

  it("does not take another backup on a restart within a day", async () => {
    const { logger } = createTestLogger();
    const dir = dataDir();
    const clock = createFakeClock();
    const backups = () => readdirSync(join(dir, "backups"));

    const first = await bootstrap({ env: baseEnv(dir), logger, clock });
    await first.close();
    clock.advance(3_600_000);
    const second = await bootstrap({ env: baseEnv(dir), logger, clock });
    await second.close();

    expect(backups()).toEqual(["ddns-manager-20261218T090000Z.db"]);
  });

  it("builds its own logger from the configured level", async () => {
    const app = await bootstrap({ env: { ...baseEnv(dataDir()), DDNS_LOG_LEVEL: "silent" } });

    await app.close();
    expect(app.logger.level).toBe("silent");
  });

  it("passes the file reader on to the configuration", async () => {
    const { logger } = createTestLogger();
    const env = {
      ...baseEnv(dataDir()),
      DDNS_HOST: undefined,
      DDNS_HOST_FILE: "/run/secrets/host",
    };

    const app = await bootstrap({ env, readFile: () => "127.0.0.1\n", logger });

    await app.close();
    expect(app.address.address).toBe("127.0.0.1");
  });

  it("fails fast on invalid configuration", async () => {
    await expect(bootstrap({ env: { DDNS_PORT: "nope" } })).rejects.toBeInstanceOf(ConfigError);
  });

  it("closes the database when the database is too new", async () => {
    const { logger } = createTestLogger();
    const dir = dataDir();
    const env = baseEnv(dir);
    const db = Database.open(env.DDNS_DATABASE_PATH);
    db.exec(`CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT;
      INSERT INTO schema_migrations VALUES (1, 'initial', 'x', 'now'), (2, 'future', 'y', 'now');`);
    db.close();

    await expect(bootstrap({ env, logger })).rejects.toThrow(/refusing to start|was changed/);
  });

  it("stops the jobs and closes the database when the port is taken", async () => {
    const { logger, entries } = createTestLogger();
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const { port } = blocker.address() as { port: number };

    try {
      await expect(
        bootstrap({ env: { ...baseEnv(dataDir()), DDNS_PORT: String(port) }, logger }),
      ).rejects.toMatchObject({
        code: "EADDRINUSE",
      });
      expect(entries).toContainEqual(expect.objectContaining({ msg: "database ready" }));
    } finally {
      blocker.close();
    }
  });

  it("can be closed more than once", async () => {
    const { logger } = createTestLogger();
    const app = await bootstrap({ env: { ...baseEnv(dataDir()), DDNS_BACKUP_KEEP: "0" }, logger });

    await Promise.all([app.close(), app.close()]);
    await expect(app.close()).resolves.toBeUndefined();
  });
});
