import { describe, expect, it, vi } from "vitest";
import { createTestDatabase, ip, seedDomain } from "../../test/helpers/database.js";
import { fastHasher } from "../../test/helpers/hasher.js";
import type { ResponseStyle } from "../domain/dyndns.js";
import type { NewHost, PasswordHasher } from "./ports.js";
import {
  callerKey,
  type UpdateCommand,
  type UpdateLimits,
  UpdateService,
} from "./update-service.js";

const FQDN = "home.dyndns.example.com";
const CALLER = ip("9.9.9.9");

async function setup(
  options: {
    host?: Partial<NewHost>;
    style?: ResponseStyle;
    limits?: Partial<UpdateLimits>;
    passwordHasher?: PasswordHasher;
  } = {},
) {
  const test = createTestDatabase();
  const domain = seedDomain(test.repositories);
  const host = test.repositories.hosts.create({
    domainId: domain.id,
    hostname: "home",
    ttl: 60,
    updateUsername: "home-user",
    updateSecretHash: await fastHasher.hash("s3cret"),
    ...options.host,
  });
  let id = 0;
  const service = new UpdateService({
    repositories: test.repositories,
    passwordHasher: options.passwordHasher ?? fastHasher,
    clock: test.clock,
    newId: () => `01KCPPKE26${String(++id).padStart(16, "0")}`,
    style: options.style ?? "dyndns2",
    ...(options.limits === undefined ? {} : { limits: options.limits }),
  });
  const update = (query: string, overrides: Partial<UpdateCommand> = {}) =>
    service.handle({
      credentials: { username: "home-user", password: "s3cret" },
      query: new URLSearchParams(query),
      callerIp: CALLER,
      userAgent: "curl/8.14.1",
      ...overrides,
    });
  const log = () => test.repositories.updateLog.listRecent({ limit: 100 }).reverse();
  const events = () => test.repositories.outbox.findDue(100).map((entry) => entry.event);
  const current = () => test.repositories.hosts.findById(host.id);
  return { ...test, host, service, update, log, events, current };
}

const texts = (result: Awaited<ReturnType<UpdateService["handle"]>>) =>
  result.outcome.kind === "hosts"
    ? result.outcome.results.map((r) =>
        r.code === "nohost" ? "nohost" : `${r.code} ${r.addresses.map((a) => a.text).join(",")}`,
      )
    : [result.outcome.code];

describe("UpdateService – successful updates", () => {
  it("sets the caller's address when the request names none", async () => {
    const { update, current, log, events } = await setup();

    const result = await update(`hostname=${FQDN}`);

    expect(texts(result)).toEqual(["good 9.9.9.9"]);
    expect(current()).toMatchObject({ ipv4: CALLER, ipv6: null });
    expect(log()).toEqual([
      expect.objectContaining({
        result: "good",
        message: "updated A 9.9.9.9",
        sentIpv4: "9.9.9.9",
        sentIpv6: null,
        callerIp: "9.9.9.9",
        userAgent: "curl/8.14.1",
      }),
    ]);
    expect(events()).toEqual([
      expect.objectContaining({
        type: "host.ip_changed",
        data: {
          fqdn: FQDN,
          ttl: 60,
          ipv4: { old: null, new: "9.9.9.9" },
          ipv6: { old: null, new: null },
          source: "update-api",
          callerIp: "9.9.9.9",
          userAgent: "curl/8.14.1",
        },
      }),
    ]);
  });

  it("updates both families from one request", async () => {
    const { update, current, events } = await setup();

    const result = await update(`hostname=${FQDN}&myip=1.1.1.1,2606:4700:4700::1111`);

    expect(texts(result)).toEqual(["good 1.1.1.1,2606:4700:4700::1111"]);
    expect(current()).toMatchObject({ ipv4: ip("1.1.1.1"), ipv6: ip("2606:4700:4700::1111") });
    expect(events()[0]?.data).toMatchObject({
      ipv4: { old: null, new: "1.1.1.1" },
      ipv6: { old: null, new: "2606:4700:4700::1111" },
    });
  });

  it("answers nochg without event when nothing changed, but logs the contact", async () => {
    const { update, events, log } = await setup();
    await update(`hostname=${FQDN}&myip=1.1.1.1`);

    const result = await update(`hostname=${FQDN}&myip=1.1.1.1`);

    expect(texts(result)).toEqual(["nochg 1.1.1.1"]);
    expect(events()).toHaveLength(1);
    expect(log().map((entry) => entry.result)).toEqual(["good", "nochg"]);
  });

  it("keeps the other family when only one is sent and reports both", async () => {
    const { update, current, events } = await setup({ host: { ipv4: ip("1.1.1.1") } });

    const result = await update(`hostname=${FQDN}&myipv6=2606:4700:4700::1111`);

    expect(texts(result)).toEqual(["good 1.1.1.1,2606:4700:4700::1111"]);
    expect(current()).toMatchObject({ ipv4: ip("1.1.1.1"), ipv6: ip("2606:4700:4700::1111") });
    expect(events()[0]?.data).toMatchObject({
      ipv4: { old: "1.1.1.1", new: "1.1.1.1" },
      ipv6: { old: null, new: "2606:4700:4700::1111" },
    });
  });

  it("only changes the family that differs and records old and new values", async () => {
    const { update, current, clock, events } = await setup({
      host: { ipv4: ip("1.1.1.1"), ipv6: ip("2606:4700:4700::1111") },
    });
    clock.advance(60_000);

    await update(`hostname=${FQDN}&myip=1.0.0.1,2606:4700:4700::1111`);

    expect(current()).toMatchObject({
      ipv4: ip("1.0.0.1"),
      ipv4UpdatedAt: "2026-12-18T09:01:00.000Z",
      ipv6UpdatedAt: "2026-12-18T09:00:00.000Z",
    });
    expect(events()[0]?.data).toMatchObject({
      ipv4: { old: "1.1.1.1", new: "1.0.0.1" },
      ipv6: { old: "2606:4700:4700::1111", new: "2606:4700:4700::1111" },
    });
  });

  it("accepts an explicit address without a known caller address", async () => {
    const { update, events, log } = await setup();

    const result = await update(`hostname=${FQDN}&myip=1.1.1.1`, {
      callerIp: null,
      userAgent: null,
    });

    expect(texts(result)).toEqual(["good 1.1.1.1"]);
    expect(events()[0]?.data).toMatchObject({ callerIp: null, userAgent: null });
    expect(log()[0]).toMatchObject({ callerIp: null, userAgent: null });
  });

  it("shortens very long user agents", async () => {
    const { update, log } = await setup();

    await update(`hostname=${FQDN}`, { userAgent: "x".repeat(500) });

    expect(log()[0]?.userAgent).toHaveLength(200);
  });

  it("writes addresses, log entry and event atomically", async () => {
    const { update, current, log, repositories } = await setup();
    vi.spyOn(repositories.outbox, "append").mockImplementation(() => {
      throw new Error("disk full");
    });

    await expect(update(`hostname=${FQDN}&myip=1.1.1.1`)).rejects.toThrow("disk full");
    expect(current()?.ipv4).toBeNull();
    expect(log()).toEqual([]);
  });
});

describe("UpdateService – authentication", () => {
  it("asks for credentials without logging or counting a failure", async () => {
    const limits = {
      authFailures: { limit: 1, windowMs: 60_000 },
      hostRequests: { limit: 100, windowMs: 60_000 },
    };
    const { update, log } = await setup({ limits });

    for (let i = 0; i < 3; i++) {
      expect(texts(await update(`hostname=${FQDN}`, { credentials: null }))).toEqual(["badauth"]);
    }
    expect(log()).toEqual([]);
    expect(texts(await update(`hostname=${FQDN}`))).toEqual(["good 9.9.9.9"]);
  });

  it("rejects a wrong password and logs it for the host", async () => {
    const { update, log, host, current } = await setup();

    const result = await update(`hostname=${FQDN}&myip=1.1.1.1`, {
      credentials: { username: "home-user", password: "wrong" },
    });

    expect(texts(result)).toEqual(["badauth"]);
    expect(current()?.ipv4).toBeNull();
    expect(log()).toEqual([
      expect.objectContaining({
        hostId: host.id,
        result: "badauth",
        message: "wrong username or password",
      }),
    ]);
  });

  it("rejects an unknown user after doing the same hashing work", async () => {
    const { update, log } = await setup();
    const dummy = vi.spyOn(fastHasher, "verifyDummy");

    const result = await update(`hostname=${FQDN}`, {
      credentials: { username: "nobody", password: "s3cret" },
    });

    expect(texts(result)).toEqual(["badauth"]);
    expect(dummy).toHaveBeenCalledWith("s3cret");
    expect(log()).toEqual([expect.objectContaining({ hostId: null, result: "badauth" })]);
  });

  it("blocks an address after too many failed logins until the window ends", async () => {
    const limits = {
      authFailures: { limit: 2, windowMs: 60_000 },
      hostRequests: { limit: 100, windowMs: 60_000 },
    };
    const { update, clock, log } = await setup({ limits });
    const wrong = { credentials: { username: "home-user", password: "wrong" } };

    await update(`hostname=${FQDN}`, wrong);
    await update(`hostname=${FQDN}`, wrong);
    clock.advance(10_000);
    const blocked = await update(`hostname=${FQDN}`);

    expect(blocked).toEqual({ outcome: { kind: "error", code: "abuse" }, retryAfterMs: 50_000 });
    await update(`hostname=${FQDN}`);
    await update(`hostname=${FQDN}`, wrong);
    // one log entry for the block, not one per refused request
    expect(log().map((entry) => entry.result)).toEqual(["badauth", "badauth", "abuse"]);
    expect(texts(await update(`hostname=${FQDN}`, { callerIp: ip("149.112.112.112") }))).toEqual([
      "good 149.112.112.112",
    ]);

    clock.advance(50_000);
    expect(texts(await update(`hostname=${FQDN}`))).toEqual(["good 9.9.9.9"]);
  });

  it("counts failures without a caller address under one key", async () => {
    const limits = {
      authFailures: { limit: 1, windowMs: 60_000 },
      hostRequests: { limit: 100, windowMs: 60_000 },
    };
    const { update } = await setup({ limits });
    const wrong = { credentials: { username: "x", password: "y" }, callerIp: null };

    await update(`hostname=${FQDN}&myip=1.1.1.1`, wrong);

    expect(texts(await update(`hostname=${FQDN}&myip=1.1.1.1`, { callerIp: null }))).toEqual([
      "abuse",
    ]);
  });
});

describe("UpdateService – brute-force protection", () => {
  const strictAuth = {
    authFailures: { limit: 2, windowMs: 60_000 },
    accountFailures: { limit: 3, windowMs: 60_000 },
  };
  const wrong = { credentials: { username: "home-user", password: "wrong" } };

  it("counts IPv6 callers per /64, so rotating addresses does not help", async () => {
    const { update } = await setup({ limits: strictAuth });

    await update(`hostname=${FQDN}`, { ...wrong, callerIp: ip("2a00:1450:4001:81a::1") });
    await update(`hostname=${FQDN}`, { ...wrong, callerIp: ip("2a00:1450:4001:81a::2") });

    expect(
      texts(await update(`hostname=${FQDN}`, { callerIp: ip("2a00:1450:4001:81a::3") })),
    ).toEqual(["abuse"]);
    expect(
      texts(await update(`hostname=${FQDN}`, { callerIp: ip("2a00:1450:4001:81b::1") })),
    ).toEqual(["good 2a00:1450:4001:81b::1"]);
  });

  it("refuses new addresses for an account under distributed attack, but not its known router", async () => {
    const { update, log } = await setup({ limits: strictAuth });
    await update(`hostname=${FQDN}`, { callerIp: ip("1.1.1.1") }); // the router logs in successfully

    for (const attacker of ["8.8.8.8", "8.8.4.4", "4.4.4.4"]) {
      await update(`hostname=${FQDN}`, { ...wrong, callerIp: ip(attacker) });
    }

    const result = await update(`hostname=${FQDN}`, { callerIp: ip("9.9.9.9") });
    expect(result).toEqual({ outcome: { kind: "error", code: "abuse" }, retryAfterMs: 60_000 });
    expect(texts(await update(`hostname=${FQDN}`, { callerIp: ip("1.1.1.1") }))).toEqual([
      "nochg 1.1.1.1",
    ]);
    await update(`hostname=${FQDN}`, { callerIp: ip("149.112.112.112") });
    expect(log().filter((entry) => entry.result === "abuse")).toEqual([
      expect.objectContaining({
        hostId: null,
        message: expect.stringContaining("for this username"),
      }),
    ]);
  });

  it("treats unknown usernames the same, so the answer does not reveal which exist", async () => {
    const { update } = await setup({ limits: strictAuth });
    const unknown = { credentials: { username: "nobody", password: "x" } };
    for (const attacker of ["8.8.8.8", "8.8.4.4", "4.4.4.4"]) {
      await update(`hostname=${FQDN}`, { ...unknown, callerIp: ip(attacker) });
    }

    expect(
      texts(await update(`hostname=${FQDN}`, { ...unknown, callerIp: ip("1.0.0.1") })),
    ).toEqual(["abuse"]);
  });

  it("remembers a bounded number of addresses per account", async () => {
    const { update } = await setup({
      limits: { ...strictAuth, hostRequests: { limit: 1000, windowMs: 60_000 } },
    });
    for (let i = 1; i <= 17; i++) {
      await update(`hostname=${FQDN}`, { callerIp: ip(`9.9.9.${i}`) });
    }
    for (const attacker of ["8.8.8.8", "8.8.4.4", "4.4.4.4"]) {
      await update(`hostname=${FQDN}`, { ...wrong, callerIp: ip(attacker) });
    }

    expect(texts(await update(`hostname=${FQDN}`, { callerIp: ip("9.9.9.1") }))).toEqual(["abuse"]);
    expect(texts(await update(`hostname=${FQDN}`, { callerIp: ip("9.9.9.17") }))).toEqual([
      "nochg 9.9.9.17",
    ]);
  });

  it("logs a host rate limit once per window", async () => {
    const { update, log } = await setup({
      limits: { hostRequests: { limit: 1, windowMs: 60_000 } },
    });

    for (let i = 0; i < 4; i++) await update(`hostname=${FQDN}`);

    expect(log().map((entry) => entry.result)).toEqual(["good", "abuse"]);
  });
});

describe("callerKey", () => {
  it.each([
    [null, "unknown"],
    ["9.9.9.9", "9.9.9.9"],
    ["2a00:1450:4001:81a::1", "2a00:1450:4001:81a::/64"],
    ["2a00:1450:4001:81a:ffff:ffff:ffff:ffff", "2a00:1450:4001:81a::/64"],
  ])("%s → %s", (address, key) => {
    expect(callerKey(address === null ? null : ip(address))).toBe(key);
  });
});

describe("UpdateService – concurrency", () => {
  it("compares against the stored host, so overlapping requests do not both report a change", async () => {
    const { update, events, log } = await setup();

    // From two addresses: one caller gets only one password check at a time.
    const results = await Promise.all([
      update(`hostname=${FQDN}&myip=1.1.1.1`),
      update(`hostname=${FQDN}&myip=1.1.1.1`, { callerIp: ip("8.8.4.4") }),
    ]);

    expect(results.flatMap(texts).sort()).toEqual(["good 1.1.1.1", "nochg 1.1.1.1"]);
    expect(events()).toHaveLength(1);
    expect(
      log()
        .map((entry) => entry.result)
        .sort(),
    ).toEqual(["good", "nochg"]);
  });

  it("records the actual previous address when another request changed it meanwhile", async () => {
    const { update, events, current } = await setup();

    await Promise.all([
      update(`hostname=${FQDN}&myip=1.1.1.1`),
      update(`hostname=${FQDN}&myip=1.0.0.1`, { callerIp: ip("8.8.4.4") }),
    ]);

    // whichever finished its password check first wrote first; the second must see that value as old
    const changes = events().map((event) =>
      event.type === "host.ip_changed" ? event.data.ipv4 : null,
    );
    expect(changes).toHaveLength(2);
    expect(changes[0]?.old).toBeNull();
    expect(changes[1]?.old).toBe(changes[0]?.new);
    expect(current()?.ipv4?.text).toBe(changes[1]?.new);
    expect([changes[0]?.new, changes[1]?.new].sort()).toEqual(["1.0.0.1", "1.1.1.1"]);
  });

  it("answers nohost if the host is deleted during the password check", async () => {
    let remove = () => undefined as unknown;
    const slowHasher: PasswordHasher = {
      hash: (secret) => fastHasher.hash(secret),
      verify: async (hash, secret) => {
        const ok = await fastHasher.verify(hash, secret);
        remove();
        return ok;
      },
      verifyDummy: (secret) => fastHasher.verifyDummy(secret),
    };
    const { update, repositories, host, log } = await setup({ passwordHasher: slowHasher });
    remove = () => repositories.hosts.delete(host.id);

    expect(texts(await update(`hostname=${FQDN}&myip=1.1.1.1`))).toEqual(["nohost"]);
    expect(log()).toEqual([
      expect.objectContaining({
        hostId: null,
        result: "nohost",
        message: "host was deleted during the request",
      }),
    ]);
  });

  it("keeps a log entry without host if the host vanished before an error was logged", async () => {
    let remove = () => undefined as unknown;
    const slowHasher: PasswordHasher = {
      hash: (secret) => fastHasher.hash(secret),
      verify: async (hash, secret) => {
        const ok = await fastHasher.verify(hash, secret);
        remove();
        return ok;
      },
      verifyDummy: (secret) => fastHasher.verifyDummy(secret),
    };
    const { update, repositories, host, log } = await setup({ passwordHasher: slowHasher });
    remove = () => repositories.hosts.delete(host.id);

    expect(texts(await update("hostname=home"))).toEqual(["notfqdn"]);
    expect(log()).toEqual([
      expect.objectContaining({
        hostId: null,
        result: "notfqdn",
        message: expect.stringMatching(/\(host deleted\)$/),
      }),
    ]);
  });

  it("does not hide other errors while logging", async () => {
    const { update, repositories } = await setup();
    vi.spyOn(repositories.updateLog, "append").mockImplementation(() => {
      throw new Error("disk I/O error");
    });

    await expect(update(`hostname=${FQDN}`)).rejects.toThrow("disk I/O error");
  });
});

describe("UpdateService – limits and validation", () => {
  it("limits requests per host", async () => {
    const limits = {
      authFailures: { limit: 10, windowMs: 60_000 },
      hostRequests: { limit: 2, windowMs: 60_000 },
    };
    const { update, log, host } = await setup({ limits });

    await update(`hostname=${FQDN}`);
    await update(`hostname=${FQDN}`);
    const result = await update(`hostname=${FQDN}`);

    expect(result).toEqual({ outcome: { kind: "error", code: "abuse" }, retryAfterMs: 60_000 });
    expect(log().at(-1)).toMatchObject({ hostId: host.id, result: "abuse" });
  });

  it("logs and returns protocol errors for the host", async () => {
    const { update, log, host } = await setup();

    expect(texts(await update("hostname=home"))).toEqual(["notfqdn"]);
    expect(texts(await update(`hostname=${FQDN}&myip=1.2.3`))).toEqual(["badrequest"]);
    expect(log().map((entry) => [entry.hostId, entry.result])).toEqual([
      [host.id, "notfqdn"],
      [host.id, "badrequest"],
    ]);
  });

  it("answers nohost for a disabled host", async () => {
    const { update, log, current } = await setup({ host: { enabled: false } });

    expect(texts(await update(`hostname=${FQDN},other.dyndns.example.com`))).toEqual([
      "nohost",
      "nohost",
    ]);
    expect(current()?.ipv4).toBeNull();
    expect(log()[0]).toMatchObject({ result: "nohost", message: "host is disabled" });
  });

  it("answers nohost for names that do not belong to the credentials", async () => {
    const { update, log } = await setup();

    const result = await update(`hostname=other.dyndns.example.com,${FQDN}`);

    expect(texts(result)).toEqual(["nohost", "good 9.9.9.9"]);
    expect(log().map((entry) => entry.result)).toEqual(["nohost", "good"]);
  });

  it.each(["10.0.0.1", "fd00::1", "127.0.0.1", "192.0.2.1", "2001:db8::1"])(
    "rejects the non-public address %s",
    async (address) => {
      const { update, log, current } = await setup();

      expect(texts(await update(`hostname=${FQDN}&myip=${address}`))).toEqual(["badrequest"]);
      expect(current()).toMatchObject({ ipv4: null, ipv6: null });
      expect(log()[0]?.message).toBe(`${ip(address).text} is not a public address`);
    },
  );

  it("rejects a non-public caller address as well", async () => {
    const { update } = await setup();

    expect(texts(await update(`hostname=${FQDN}`, { callerIp: ip("192.168.1.10") }))).toEqual([
      "badrequest",
    ]);
  });

  it("accepts non-public addresses for hosts that allow them", async () => {
    const { update } = await setup({ host: { allowPrivateIps: true } });

    expect(texts(await update(`hostname=${FQDN}&myip=10.0.0.1`))).toEqual(["good 10.0.0.1"]);
  });

  it("ignores a disabled family and reports the current addresses", async () => {
    const { update, current, events } = await setup({
      host: { ipv6Enabled: false, ipv4: ip("1.1.1.1") },
    });

    const result = await update(`hostname=${FQDN}&myipv6=2606:4700:4700::1111`);

    expect(texts(result)).toEqual(["nochg 1.1.1.1"]);
    expect(current()?.ipv6).toBeNull();
    expect(events()).toEqual([]);
  });

  it("ignores a disabled IPv4 family as well", async () => {
    const { update, current } = await setup({ host: { ipv4Enabled: false } });

    expect(texts(await update(`hostname=${FQDN}&myip=1.1.1.1,2606:4700:4700::1111`))).toEqual([
      "good 2606:4700:4700::1111",
    ]);
    expect(current()?.ipv4).toBeNull();
  });

  it("refuses a request without any address when the caller is unknown", async () => {
    const { update, log } = await setup();

    expect(texts(await update(`hostname=${FQDN}`, { callerIp: null }))).toEqual(["badrequest"]);
    expect(log()[0]?.message).toBe("no address in the request and the caller address is unknown");
  });

  it("legacy style falls back to the caller for an invalid address", async () => {
    const { update } = await setup({ style: "legacy" });

    expect(texts(await update(`hostname=${FQDN}&myip=<ipaddr>`))).toEqual(["good 9.9.9.9"]);
  });
});
