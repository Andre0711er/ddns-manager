import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFakeProvider } from "../../test/helpers/dns.js";
import { fastHasher } from "../../test/helpers/hasher.js";
import {
  changeLegacyDatabase,
  createLegacyDatabase,
  LEGACY_SAMPLE,
} from "../../test/helpers/legacy-database.js";
import { Database } from "../infrastructure/db/database.js";
import { runCli, USAGE } from "./run.js";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "ddns-cli-"));
  const out: string[] = [];
  const err: string[] = [];
  const env = { DDNS_DATABASE_PATH: join(dir, "ddns.db") };
  const run = (...argv: string[]) =>
    runCli(argv, {
      env,
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      passwordHasher: fastHasher,
      newPassword: () => "Temporary-Password-1",
      clock: { now: () => Date.parse("2026-12-18T09:00:00.000Z") },
    });
  const users = () => {
    const db = Database.open(env.DDNS_DATABASE_PATH);
    try {
      return db.all("SELECT username, email, role, must_change_password FROM users ORDER BY id");
    } finally {
      db.close();
    }
  };
  return { run, out, err, env, users };
}

describe("runCli", () => {
  it.each([[[]], [["help"]], [["--help"]], [["-h"]]])("shows the usage for %j", async (argv) => {
    const { run, out } = setup();

    expect(await run(...argv)).toBe(0);
    expect(out).toEqual([USAGE]);
  });

  it.each([
    [["user:delete", "x"], 'Unknown command "user:delete".'],
    [["user:create"], "user:create needs a username."],
    [["user:create", "a", "b"], "Unexpected arguments: b"],
    [["user:create", "admin", "--root"], "Unknown option '--root'"],
    [["user:reset-password"], "user:reset-password needs a username."],
    [["user:reset-2fa"], "user:reset-2fa needs a username."],
    [["import-legacy"], "import-legacy needs a path."],
    [["import-legacy", "old.db", "--provider", "route53"], 'Unknown provider "route53"'],
    [["import-legacy", "old.db", "--zone", "dyndns.example.com"], "--zone needs <domain>=<zone>"],
    [["import-legacy", "old.db", "--zone", "a=b=c"], "--zone needs <domain>=<zone>"],
    [["dns:check", "extra"], "Unexpected arguments: extra"],
  ])("refuses %j", async (argv, message) => {
    const { run, err } = setup();

    expect(await run(...argv)).toBe(2);
    expect(err[0]).toContain(message);
    expect(err[0]).toContain("Usage:");
  });

  it("creates an administrator with a temporary password", async () => {
    const { run, out, users } = setup();

    expect(await run("user:create", "Admin", "--admin", "--email", "admin@example.com")).toBe(0);

    expect(out).toEqual([
      'Created administrator "admin".',
      "Temporary password: Temporary-Password-1",
      "It must be changed at the first sign-in.",
    ]);
    expect(users()).toEqual([
      { username: "admin", email: "admin@example.com", role: "admin", must_change_password: 1 },
    ]);
  });

  it("hashes with the real Argon2id parameters and generates passwords by default", async () => {
    const { env } = setup();
    const out: string[] = [];

    expect(
      await runCli(["user:create", "admin"], { env, out: (line) => out.push(line), err: () => {} }),
    ).toBe(0);

    expect(out[1]).toMatch(/^Temporary password: [0-9A-Za-z]{20}$/);
  });

  it("creates a regular user", async () => {
    const { run, out, users } = setup();

    expect(await run("user:create", "operator")).toBe(0);

    expect(out[0]).toBe('Created user "operator".');
    expect(users()[0]).toMatchObject({ role: "user" });
  });

  it("resets a password", async () => {
    const { run, out } = setup();
    await run("user:create", "operator");
    out.length = 0;

    expect(await run("user:reset-password", "OPERATOR")).toBe(0);

    expect(out).toEqual([
      'Password of "operator" reset; all sessions ended.',
      "Temporary password: Temporary-Password-1",
      "It must be changed at the next sign-in.",
    ]);
  });

  it.each([
    [["user:create", "x"], /^Error: the username must have/],
    [["user:reset-password", "nobody"], /^Error: user "nobody" does not exist$/],
  ])("reports %j as an error", async (argv, message) => {
    const { run, err } = setup();

    expect(await run(...argv)).toBe(1);
    expect(err).toEqual([expect.stringMatching(message)]);
  });

  it("reports a taken username", async () => {
    const { run, err } = setup();
    await run("user:create", "admin");

    expect(await run("user:create", "admin")).toBe(1);
    expect(err).toEqual(["Error: the username or email address is already taken"]);
  });

  it("turns off two-factor sign-in of a user", async () => {
    const { run, out, err, env } = setup();
    await run("user:create", "admin", "--admin");
    const db = Database.open(env.DDNS_DATABASE_PATH);
    db.run(
      "UPDATE users SET totp_secret_enc = 'sealed', totp_enabled_at = '2026-12-18T09:00:00.000Z'",
    );
    db.close();
    out.length = 0;

    expect(await run("user:reset-2fa", "ADMIN")).toBe(0);
    expect(out).toEqual(['Two-factor sign-in of "admin" turned off; all sessions ended.']);

    expect(await run("user:reset-2fa", "admin")).toBe(1);
    expect(err).toEqual(["Error: admin has no two-factor sign-in"]);
  });

  it("imports the legacy database, previews with --dry-run and can run again", async () => {
    const { run, out, env } = setup();
    const legacy = createLegacyDatabase(LEGACY_SAMPLE);
    const zone = ["--zone", "DynDNS.example.com.=example.com"];

    expect(await run("import-legacy", legacy, ...zone, "--dry-run")).toBe(0);
    expect(out).toEqual([
      "+ domain dyndns.example.com (zone example.com, provider hetzner, TTL 60)",
      "+ host home.dyndns.example.com (203.0.113.10, TTL 60)",
      "+ host office.dyndns.example.com (2001:db8::10, TTL 300)",
      "+ CNAME www.dyndns.example.com → home.dyndns.example.com",
      "+ 2 update log entries",
      "Dry run: nothing was changed.",
    ]);
    const hosts = () => {
      const db = Database.open(env.DDNS_DATABASE_PATH);
      try {
        return db.all("SELECT hostname, ipv4, ipv6, ttl FROM hosts ORDER BY id");
      } finally {
        db.close();
      }
    };
    expect(hosts()).toEqual([]);

    out.length = 0;
    expect(await run("import-legacy", legacy, ...zone)).toBe(0);
    expect(out.at(-1)).toBe(
      "Imported 1 new domain(s), 2 new and 0 updated host(s), 1 CNAME(s) and 2 update log entries.",
    );
    expect(hosts()).toEqual([
      { hostname: "home", ipv4: "203.0.113.10", ipv6: null, ttl: 60 },
      { hostname: "office", ipv4: null, ipv6: "2001:db8::10", ttl: 300 },
    ]);

    changeLegacyDatabase(
      legacy,
      `UPDATE hosts SET ip = '203.0.113.20', ttl = 120, password = 'new', last_update = '2026-12-18 08:00:00+00:00' WHERE id = 1;
       UPDATE hosts SET password = 'changed' WHERE id = 2;
       INSERT INTO hosts (id, hostname, domain, ttl, user_name, password) VALUES (4, 'new', 'dyndns.example.com', 60, 'new', 'pw');
       INSERT INTO c_names (id, hostname, target_id, ttl) VALUES (2, 'www', 2, 60);`,
    );
    out.length = 0;
    expect(await run("import-legacy", legacy, "--provider", "dry-run")).toBe(0);
    expect(out).toEqual([
      "~ host home.dyndns.example.com: address 203.0.113.20, TTL 120, password",
      "~ host office.dyndns.example.com: password",
      "+ host new.dyndns.example.com (no address, TTL 60)",
      "+ 0 update log entries",
      "! CNAME www.dyndns.example.com: exists with another target, left as it is",
      "Imported 0 new domain(s), 1 new and 2 updated host(s), 0 CNAME(s) and 0 update log entries.",
    ]);

    changeLegacyDatabase(
      legacy,
      `UPDATE hosts SET ip = '203.0.113.30', last_update = '2026-12-18 08:30:00+00:00' WHERE id = 1;
       UPDATE hosts SET ip = '192.168.1.30', last_update = '2026-12-18 08:30:00+00:00' WHERE id = 4;`,
    );
    out.length = 0;
    expect(await run("import-legacy", legacy, "--dry-run")).toBe(0);
    expect(out.slice(0, 3)).toEqual([
      "~ host home.dyndns.example.com: address 203.0.113.30",
      "= host office.dyndns.example.com (unchanged)",
      "~ host new.dyndns.example.com: address 192.168.1.30, allow private addresses",
    ]);
  });

  it("stores copies of the imported passwords once DDNS_APP_SECRET is set", async () => {
    const { run, out, env } = setup();
    const legacy = createLegacyDatabase(LEGACY_SAMPLE);
    const zone = ["--zone", "dyndns.example.com=example.com"];
    expect(await run("import-legacy", legacy, ...zone)).toBe(0);
    const copies = () => {
      const db = Database.open(env.DDNS_DATABASE_PATH);
      try {
        return db.all("SELECT update_secret_enc IS NOT NULL AS copy FROM hosts ORDER BY id");
      } finally {
        db.close();
      }
    };
    expect(copies()).toEqual([{ copy: 0 }, { copy: 0 }]);

    Object.assign(env, { DDNS_APP_SECRET: "s".repeat(40) });
    out.length = 0;
    expect(await run("import-legacy", legacy)).toBe(0);

    expect(out.slice(0, 2)).toEqual([
      "~ host home.dyndns.example.com: copy of the password",
      "~ host office.dyndns.example.com: copy of the password",
    ]);
    expect(copies()).toEqual([{ copy: 1 }, { copy: 1 }]);
  });

  it("refuses to import while a domain lacks its zone", async () => {
    const { run, out, err } = setup();

    expect(await run("import-legacy", createLegacyDatabase(LEGACY_SAMPLE))).toBe(1);

    expect(out).toContain(
      "! domain dyndns.example.com: no zone given (--zone dyndns.example.com=<zone>), its 2 host(s) skipped",
    );
    expect(err).toEqual([
      "Error: give the DNS zone of dyndns.example.com with --zone <domain>=<zone>; nothing was imported",
    ]);
  });

  it("reports an unreadable legacy database without creating the new one", async () => {
    const { run, err, env } = setup();

    expect(await run("import-legacy", join(tmpdir(), "missing-dir", "ddns.db"))).toBe(1);

    expect(err[0]).toMatch(/^Error: cannot open /);
    expect(existsSync(env.DDNS_DATABASE_PATH)).toBe(false);
  });

  it("compares the records with Hetzner without changing them", async () => {
    const { run, out, env } = setup();
    await run(
      "import-legacy",
      createLegacyDatabase(LEGACY_SAMPLE),
      "--zone",
      "dyndns.example.com=example.com",
    );
    const db = Database.open(env.DDNS_DATABASE_PATH);
    db.run(
      "INSERT INTO domains (fqdn, provider, zone, default_ttl, created_at, updated_at) VALUES ('test.example.org', 'dry-run', 'example.org', 60, 'T', 'T')",
    );
    db.close();
    const hetzner = createFakeProvider({
      "example.com": [
        { name: "home.dyndns.example.com", type: "A", ttl: 60, values: ["203.0.113.10"] },
        { name: "office.dyndns.example.com", type: "AAAA", ttl: 60, values: ["2001:db8::10"] },
      ],
    });
    const check = () =>
      runCli(["dns:check"], {
        env,
        out: (line) => out.push(line),
        err: () => {},
        passwordHasher: fastHasher,
        dnsProviders: { hetzner: hetzner.provider },
      });
    out.length = 0;

    expect(await check()).toBe(3);
    expect(out).toEqual([
      "! domain test.example.org uses the dry-run provider and is not checked",
      "= A home.dyndns.example.com: 203.0.113.10 (ttl 60)",
      "~ AAAA office.dyndns.example.com: found 2001:db8::10 (ttl 60), would write 2001:db8::10 (ttl 300)",
      "+ CNAME www.dyndns.example.com: missing, would write home.dyndns.example.com (ttl 60)",
      "1 of 3 record set(s) match; 0 zone(s) could not be read.",
    ]);
    expect(hetzner.calls).toEqual([{ op: "list", zone: "example.com" }]);

    hetzner.tamper("example.com", {
      name: "www.dyndns.example.com",
      type: "A",
      ttl: 60,
      values: ["198.51.100.1"],
    });
    out.length = 0;
    expect(await check()).toBe(3);
    expect(out).toContain(
      "? A www.dyndns.example.com: found 198.51.100.1 (ttl 60), not managed by ddns-manager (left alone)",
    );

    hetzner.failNext(1);
    out.length = 0;
    expect(await check()).toBe(1);
    expect(out.slice(-2)).toEqual([
      "! zone example.com: HTTP 503",
      "0 of 0 record set(s) match; 1 zone(s) could not be read.",
    ]);
  });

  it("reports matching records with exit code 0 and needs a token", async () => {
    const { out, err, env } = setup();
    const check = (dnsProviders?: Parameters<typeof runCli>[1]["dnsProviders"]) =>
      runCli(["dns:check"], {
        env,
        out: (line) => out.push(line),
        err: (line) => err.push(line),
        ...(dnsProviders === undefined ? {} : { dnsProviders }),
      });

    expect(await check({ hetzner: createFakeProvider().provider })).toBe(0);
    expect(out).toEqual(["0 of 0 record set(s) match; 0 zone(s) could not be read."]);

    expect(await check()).toBe(1);
    expect(err).toEqual(["Error: dns:check needs DDNS_HETZNER_API_TOKEN"]);

    const withToken = await runCli(["dns:check"], {
      env: { ...env, DDNS_HETZNER_API_TOKEN: "test-token" },
      out: () => {},
      err: () => {},
    });
    // No domains, so the real provider is built but never called.
    expect(withToken).toBe(0);
  });

  it("reports an invalid configuration", async () => {
    const out: string[] = [];
    const err: string[] = [];

    const code = await runCli(["user:create", "admin"], {
      env: { DDNS_PORT: "nope" },
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    });

    expect(code).toBe(1);
    expect(err[0]).toMatch(/^Error: Invalid configuration:/);
  });

  it("passes unexpected errors on and closes the database", async () => {
    const { env } = setup();

    await expect(
      runCli(["user:create", "admin"], {
        env,
        out: () => {},
        err: () => {},
        passwordHasher: {
          ...fastHasher,
          hash: async () => {
            throw new Error("out of memory");
          },
        },
      }),
    ).rejects.toThrow("out of memory");
    const db = Database.open(env.DDNS_DATABASE_PATH);
    db.close();
  });
});
