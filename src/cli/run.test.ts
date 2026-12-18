import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fastHasher } from "../../test/helpers/hasher.js";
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
