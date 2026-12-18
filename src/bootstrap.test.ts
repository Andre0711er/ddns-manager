import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { createServer as createHttpServer, type IncomingHttpHeaders } from "node:http";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createFakeClock } from "../test/helpers/clock.js";
import { createFakeProvider } from "../test/helpers/dns.js";
import { fastHasher } from "../test/helpers/hasher.js";
import { createTestLogger } from "../test/helpers/logger.js";
import { SYSTEM } from "./application/actor.js";
import { bootstrap } from "./bootstrap.js";
import { ConfigError } from "./config.js";
import { createEvent } from "./domain/events.js";
import { parseIp } from "./domain/ip.js";
import { Database } from "./infrastructure/db/database.js";
import { verifyWebhook } from "./infrastructure/webhooks/signature.js";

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
        expect.objectContaining({
          msg: "database ready",
          applied: [
            "1-initial",
            "2-sync-state-zone",
            "3-webhook-queue",
            "4-audit-username",
            "5-two-factor",
            "6-update-secret-copy",
          ],
        }),
      );
      await expect
        .poll(() => existsSync(join(dir, "backups")) && readdirSync(join(dir, "backups")))
        .toEqual(["ddns-manager-20261218T090000Z.db"]);
    } finally {
      await app.close();
    }
    expect(() => app.repositories.domains.list()).toThrow(/not open/);
  });

  it("serves the update API end to end and syncs the change to DNS", async () => {
    const { logger } = createTestLogger();
    const hetzner = createFakeProvider();
    const app = await bootstrap({
      env: { ...baseEnv(dataDir()), DDNS_BACKUP_KEEP: "0", DDNS_TRUSTED_PROXIES: "127.0.0.1" },
      logger,
      dnsProviders: { hetzner: hetzner.provider },
      passwordHasher: fastHasher,
      updateLimits: {
        authFailures: { limit: 10, windowMs: 60_000 },
        hostRequests: { limit: 1, windowMs: 60_000 },
      },
    });

    try {
      const domain = app.domains.create(SYSTEM, {
        fqdn: "dyndns.example.com",
        provider: "hetzner",
        zone: "example.com",
        defaultTtl: 60,
        allowWildcard: false,
      });
      const { secret } = await app.hosts.create(SYSTEM, {
        domainId: domain.id,
        hostname: "home",
        updateUsername: "home-user",
      });
      expect(secret).toMatch(/^[0-9A-Za-z]{32}$/);
      const update = () =>
        fetch(`http://127.0.0.1:${app.address.port}/nic/update?hostname=home.dyndns.example.com`, {
          headers: {
            authorization: `Basic ${Buffer.from(`home-user:${secret}`).toString("base64")}`,
            "x-forwarded-for": "9.9.9.9",
          },
        });

      expect(await (await update()).text()).toBe("good 9.9.9.9\n");
      await vi.waitFor(() =>
        expect(hetzner.state("example.com")).toEqual([
          { name: "home.dyndns.example.com", type: "A", ttl: 60, values: ["9.9.9.9"] },
        ]),
      );
      await vi.waitFor(() => expect(app.repositories.outbox.findDue(10)).toEqual([]));
      expect(
        app.repositories.syncState.find({
          provider: "hetzner",
          recordName: "home.dyndns.example.com",
          recordType: "A",
        }),
      ).toMatchObject({ status: "synced", syncedValue: "9.9.9.9 (ttl 60)" });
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
        [
          "1-initial",
          "2-sync-state-zone",
          "3-webhook-queue",
          "4-audit-username",
          "5-two-factor",
          "6-update-secret-copy",
        ],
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

  it("delivers a signed webhook for an update", async () => {
    const { logger } = createTestLogger();
    const received: { headers: IncomingHttpHeaders; body: string }[] = [];
    const receiver = createHttpServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk));
      req.on("end", () => {
        received.push({ headers: req.headers, body });
        res.end("thanks");
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
    const { port } = receiver.address() as AddressInfo;
    const app = await bootstrap({
      env: {
        ...baseEnv(dataDir()),
        DDNS_BACKUP_KEEP: "0",
        DDNS_TRUSTED_PROXIES: "127.0.0.1",
        DDNS_APP_SECRET: "e2e-app-secret-with-at-least-32-characters",
        DDNS_WEBHOOK_ALLOWED_TARGETS: "127.0.0.1",
      },
      logger,
      dnsProviders: { hetzner: createFakeProvider().provider },
      passwordHasher: fastHasher,
    });

    try {
      const { webhook, secret } = app.webhooks.create(SYSTEM, {
        name: "receiver",
        url: `http://127.0.0.1:${port}/hook`,
        eventTypes: ["host.ip_changed"],
      });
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

      const response = await fetch(
        `http://127.0.0.1:${app.address.port}/nic/update?hostname=home.dyndns.example.com`,
        {
          headers: {
            authorization: `Basic ${Buffer.from("home-user:s3cret").toString("base64")}`,
            "x-forwarded-for": "9.9.9.9",
          },
        },
      );
      expect(await response.text()).toBe("good 9.9.9.9\n");

      await vi.waitFor(() => expect(received).toHaveLength(1));
      const [message] = received as [{ headers: IncomingHttpHeaders; body: string }];
      expect(JSON.parse(message.body)).toMatchObject({
        type: "host.ip_changed",
        data: { fqdn: "home.dyndns.example.com", ipv4: { old: null, new: "9.9.9.9" } },
      });
      expect(
        verifyWebhook(
          secret,
          {
            id: message.headers["webhook-id"] as string,
            timestamp: message.headers["webhook-timestamp"] as string,
            signature: message.headers["webhook-signature"] as string,
          },
          message.body,
          Math.floor(Date.now() / 1000),
        ),
      ).toBe(true);
      await vi.waitFor(() =>
        expect(app.webhooks.deliveries(SYSTEM, webhook.id, 10)).toEqual([
          expect.objectContaining({
            status: "delivered",
            httpStatus: 200,
            responseExcerpt: "thanks",
          }),
        ]),
      );
    } finally {
      await app.close();
      await new Promise<void>((resolve) => receiver.close(() => resolve()));
    }
  });

  it("creates the initial administrator who can sign in and must change the password", async () => {
    const { logger, entries } = createTestLogger();
    const env = {
      ...baseEnv(dataDir()),
      DDNS_BACKUP_KEEP: "0",
      DDNS_BASE_URL: "http://127.0.0.1:8080",
      DDNS_INITIAL_ADMIN_USERNAME: "admin",
      DDNS_INITIAL_ADMIN_PASSWORD: "first start password",
    };
    const app = await bootstrap({ env, logger, passwordHasher: fastHasher });

    try {
      expect(app.repositories.users.list()).toEqual([
        expect.objectContaining({ username: "admin", role: "admin", mustChangePassword: true }),
      ]);
      expect(entries).toContainEqual(
        expect.objectContaining({ msg: "initial administrator created" }),
      );

      const base = `http://127.0.0.1:${app.address.port}`;
      const login = await fetch(`${base}/login`, {
        method: "POST",
        redirect: "manual",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: "http://127.0.0.1:8080",
        },
        body: "login=admin&password=first%20start%20password",
      });
      expect([login.status, login.headers.get("location")]).toEqual([303, "/account/password"]);
      const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] as string;
      expect(cookie).toMatch(/^ddns_session=/);
      const home = await fetch(`${base}/`, { redirect: "manual", headers: { cookie } });
      expect(home.headers.get("location")).toBe("/account/password");
    } finally {
      await app.close();
    }

    const again = await bootstrap({ env, logger, passwordHasher: fastHasher });
    await again.close();
    expect(again.repositories).toBeDefined();
    expect(entries.filter((e) => e.msg === "initial administrator created")).toHaveLength(1);
  });

  it("lets administrators create users and stops asking for the first one", async () => {
    const { logger, entries } = createTestLogger();
    const env = { ...baseEnv(dataDir()), DDNS_BACKUP_KEEP: "0" };
    const first = await bootstrap({ env, logger, passwordHasher: fastHasher });
    const { temporaryPassword } = await first.users.create(SYSTEM, {
      username: "ops",
      role: "admin",
    });
    await first.close();
    expect(temporaryPassword).toMatch(/^[0-9A-Za-z]{20}$/);

    entries.length = 0;
    const second = await bootstrap({ env, logger, passwordHasher: fastHasher });
    await second.close();
    expect(entries.some((e) => String(e.msg).startsWith("no users exist"))).toBe(false);
  });

  it("only logs DNS changes in dry-run mode", async () => {
    const { logger, entries } = createTestLogger();
    const app = await bootstrap({
      env: {
        ...baseEnv(dataDir()),
        DDNS_BACKUP_KEEP: "0",
        DDNS_PROVIDER_MODE: "dry-run",
        DDNS_HETZNER_API_TOKEN: "unused",
      },
      logger,
    });

    try {
      expect(entries).toContainEqual(
        expect.objectContaining({
          msg: "dns providers ready (dry run: changes are only logged)",
          providers: ["dry-run"],
        }),
      );
      const domain = app.repositories.domains.create({
        fqdn: "dyndns.example.com",
        provider: "hetzner",
        zone: "example.com",
        defaultTtl: 60,
        allowWildcard: false,
      });
      app.repositories.transaction(() => {
        const host = app.repositories.hosts.create({
          domainId: domain.id,
          hostname: "home",
          ttl: 60,
          updateUsername: "home-user",
          updateSecretHash: "$argon2id$unused",
          ipv4: parseIp("9.9.9.9"),
        });
        app.repositories.outbox.append(
          createEvent(
            "host.created",
            { fqdn: host.fqdn, ttl: 60, ipv4: "9.9.9.9", ipv6: null, actor: { type: "system" } },
            { now: () => Date.now(), newId: () => "01JFQ7Z3K2M8X4N6P9R1S5T7V0" },
          ),
        );
      });

      await vi.waitFor(() =>
        expect(entries).toContainEqual(
          expect.objectContaining({
            msg: "dry run: would write record set",
            name: "home.dyndns.example.com",
          }),
        ),
      );
    } finally {
      await app.close();
    }
  });

  it("warns when Hetzner is needed but no token is configured", async () => {
    const { logger, entries } = createTestLogger();
    const app = await bootstrap({
      env: { ...baseEnv(dataDir()), DDNS_BACKUP_KEEP: "0", DDNS_RECONCILE_INTERVAL: "0" },
      logger,
    });

    await app.close();
    expect(entries).toContainEqual(
      expect.objectContaining({
        level: "warn",
        msg: "DDNS_HETZNER_API_TOKEN is not set: domains using Hetzner will not be synced",
      }),
    );
    expect(entries).toContainEqual(
      expect.objectContaining({
        level: "warn",
        msg: "DDNS_APP_SECRET is not set: webhooks cannot be created or delivered",
      }),
    );
    expect(entries).toContainEqual(
      expect.objectContaining({
        level: "warn",
        msg: expect.stringMatching(/^no users exist: create an administrator/),
      }),
    );
    expect(entries).toContainEqual(
      expect.objectContaining({ msg: "dns providers ready", providers: ["dry-run"] }),
    );
    expect(entries.some((e) => e["job"] === "reconcile")).toBe(false);
  });

  it("uses the Hetzner provider when a token is configured", async () => {
    const { logger, entries } = createTestLogger();
    const app = await bootstrap({
      env: { ...baseEnv(dataDir()), DDNS_BACKUP_KEEP: "0", DDNS_HETZNER_API_TOKEN: "token" },
      logger,
    });

    await app.close();
    expect(entries).toContainEqual(
      expect.objectContaining({ msg: "dns providers ready", providers: ["dry-run", "hetzner"] }),
    );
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
