import { describe, expect, it } from "vitest";
import { createTestDatabase, ip, seedDomain, seedHost } from "../../test/helpers/database.js";
import { fastHasher } from "../../test/helpers/hasher.js";
import type { Host } from "../domain/entities.js";
import type { AnyDomainEvent } from "../domain/events.js";
import { createSecretBox } from "../infrastructure/crypto/secret-box.js";
import { audit, SYSTEM } from "./actor.js";
import { ValidationError } from "./errors.js";
import { UPDATE_SECRET_CONTEXT } from "./host-service.js";
import {
  type ImportOptions,
  LAST_LOG_ID_KEY,
  type LegacyData,
  type LegacyHost,
  LegacyImportService,
} from "./legacy-import.js";

const BOX = createSecretBox("a".repeat(40));

function setup(options: { readonly withBox?: boolean } = {}) {
  const test = createTestDatabase();
  let n = 0;
  const service = new LegacyImportService({
    repositories: test.repositories,
    passwordHasher: fastHasher,
    clock: test.clock,
    newId: () => `01JFQ7Z3K2M8X4N6P9R1S${String(++n).padStart(5, "0")}`,
    ...(options.withBox === true ? { secretBox: BOX } : {}),
  });
  const events = () =>
    test.db
      .all("SELECT payload FROM outbox_events ORDER BY seq")
      .map((row) => JSON.parse(row["payload"] as string) as AnyDomainEvent);
  const run = async (data: LegacyData, options: ImportOptions = OPTIONS) => {
    const plan = await service.plan(data, options);
    return { plan, result: service.apply(plan) };
  };
  return { ...test, service, events, run };
}

const OPTIONS: ImportOptions = {
  zones: new Map([["dyndns.example.com", "example.com"]]),
  provider: "hetzner",
};

const host = (overrides: Partial<LegacyHost> = {}): LegacyHost => ({
  id: 1,
  hostname: "home",
  domain: "dyndns.example.com",
  ip: "9.9.9.10",
  ttl: 60,
  lastUpdate: "2026-12-17T07:30:00.000Z",
  userName: "home",
  password: "home-secret",
  ...overrides,
});

const SAMPLE: LegacyData = {
  hosts: [
    host(),
    host({
      id: 2,
      hostname: "office",
      ip: "2001:db8::10",
      ttl: 300,
      userName: "office",
      password: "office-secret",
    }),
  ],
  cnames: [{ id: 1, hostname: "www", targetId: 1, ttl: 60 }],
  logs: [
    {
      id: 1,
      hostId: 1,
      ok: true,
      message: "No changes made",
      sentIp: "9.9.9.10",
      callerIp: "9.9.9.10",
      at: "2026-12-17T07:30:00.000Z",
      userAgent: "curl/8.5.0",
    },
    {
      id: 2,
      hostId: 2,
      ok: false,
      message: "Wrong password",
      sentIp: "2001:db8::10",
      callerIp: null,
      at: null,
      userAgent: null,
    },
  ],
};

describe("LegacyImportService, first import", () => {
  it("creates the domain, hosts, CNAMEs and log entries", async () => {
    const { run, repositories } = setup();

    const { plan, result } = await run(SAMPLE);

    expect(plan.notes).toEqual([]);
    expect(result).toEqual({
      domainsCreated: 1,
      hostsCreated: 2,
      hostsUpdated: 0,
      cnamesCreated: 1,
      logsImported: 2,
    });
    expect(repositories.domains.findByFqdn("dyndns.example.com")).toMatchObject({
      zone: "example.com",
      provider: "hetzner",
      defaultTtl: 60,
      allowWildcard: false,
    });
    const home = repositories.hosts.findByFqdn("home.dyndns.example.com");
    expect(home).toMatchObject({
      ttl: 60,
      updateUsername: "home",
      ipv4: ip("9.9.9.10"),
      ipv4UpdatedAt: "2026-12-17T07:30:00.000Z",
      ipv6: null,
      allowPrivateIps: false,
    });
    expect(await fastHasher.verify(home?.updateSecretHash as string, "home-secret")).toBe(true);
    expect(repositories.hosts.findByFqdn("office.dyndns.example.com")).toMatchObject({
      ttl: 300,
      ipv4: null,
      ipv6: ip("2001:db8::10"),
    });
    expect(repositories.cnames.findByFqdn("www.dyndns.example.com")).toMatchObject({
      targetHostId: home?.id,
      ttl: 60,
    });
    expect(repositories.updateLog.listRecent({ limit: 10 })).toEqual([
      expect.objectContaining({
        result: "badrequest",
        message: "legacy: Wrong password",
        sentIpv6: "2001:db8::10",
        at: "2026-12-18T09:00:00.000Z",
      }),
      expect.objectContaining({
        hostId: home?.id,
        result: "good",
        message: "legacy: No changes made",
        sentIpv4: "9.9.9.10",
        callerIp: "9.9.9.10",
        userAgent: "curl/8.5.0",
        at: "2026-12-17T07:30:00.000Z",
      }),
    ]);
    expect(repositories.settings.get(LAST_LOG_ID_KEY)).toBe("2");
  });

  it("writes the same events and audit entries as the UI", async () => {
    const { run, events, repositories } = setup();

    await run(SAMPLE);

    expect(events().map((event) => [event.type, event.data])).toEqual([
      [
        "host.created",
        {
          fqdn: "home.dyndns.example.com",
          ttl: 60,
          ipv4: "9.9.9.10",
          ipv6: null,
          actor: { type: "system" },
        },
      ],
      [
        "host.created",
        {
          fqdn: "office.dyndns.example.com",
          ttl: 300,
          ipv4: null,
          ipv6: "2001:db8::10",
          actor: { type: "system" },
        },
      ],
      [
        "cname.created",
        {
          fqdn: "www.dyndns.example.com",
          target: "home.dyndns.example.com",
          ttl: 60,
          actor: { type: "system" },
        },
      ],
    ]);
    expect(
      repositories.auditLog
        .list({ limit: 10 })
        .map((entry) => entry.action)
        .reverse(),
    ).toEqual([
      "domain.created",
      "host.created",
      "host.created",
      "cname.created",
      "legacy.imported",
    ]);
  });

  it("uses an existing domain without a zone and allows private addresses that were in use", async () => {
    const { run, repositories } = setup();
    seedDomain(repositories, { defaultTtl: 120 });

    const { result } = await run(
      {
        hosts: [
          host({ ip: "192.168.1.10", ttl: null, lastUpdate: null }),
          host({ id: 2, hostname: "empty", userName: "empty", ip: null }),
        ],
        cnames: [],
        logs: [],
      },
      { zones: new Map(), provider: "dry-run" },
    );

    expect(result.domainsCreated).toBe(0);
    expect(repositories.hosts.findByFqdn("home.dyndns.example.com")).toMatchObject({
      ttl: 120,
      ipv4: ip("192.168.1.10"),
      ipv4UpdatedAt: "2026-12-18T09:00:00.000Z",
      allowPrivateIps: true,
    });
    expect(repositories.hosts.findByFqdn("empty.dyndns.example.com")).toMatchObject({
      ipv4: null,
      ipv6: null,
      allowPrivateIps: false,
    });
    expect(repositories.settings.get(LAST_LOG_ID_KEY)).toBeNull();
  });

  it("gives a new domain the most common TTL of its hosts and the chosen provider", async () => {
    const { run, repositories } = setup();

    await run(
      {
        hosts: [
          host({ ttl: 300 }),
          host({ id: 2, hostname: "b", userName: "b", ttl: 120 }),
          host({ id: 3, hostname: "c", userName: "c", ttl: 120 }),
          host({ id: 4, hostname: "d", userName: "d", ttl: null }),
        ],
        cnames: [],
        logs: [],
      },
      { ...OPTIONS, provider: "dry-run" },
    );

    expect(repositories.domains.findByFqdn("dyndns.example.com")).toMatchObject({
      defaultTtl: 120,
      provider: "dry-run",
    });
  });
});

describe("LegacyImportService, running again", () => {
  it("changes nothing when the legacy data is the same", async () => {
    const { run, events, repositories } = setup();
    await run(SAMPLE);
    const before = events().length;

    const { plan, result } = await run(SAMPLE);

    expect(plan.hosts.map((item) => item.kind)).toEqual(["unchanged", "unchanged"]);
    expect(result).toEqual({
      domainsCreated: 0,
      hostsCreated: 0,
      hostsUpdated: 0,
      cnamesCreated: 0,
      logsImported: 0,
    });
    expect(events()).toHaveLength(before);
    expect(repositories.updateLog.listRecent({ limit: 10 })).toHaveLength(2);
  });

  it("brings hosts to the legacy address, TTL and password", async () => {
    const { run, events, repositories, clock } = setup();
    await run(SAMPLE);
    const home = repositories.hosts.findByFqdn("home.dyndns.example.com");
    repositories.hosts.setAddresses(home?.id as number, { ipv6: ip("2001:db8::1") });
    const before = events().length;
    clock.advance(60_000);

    const { plan, result } = await run({
      ...SAMPLE,
      hosts: [
        host({
          ip: "9.9.9.99",
          ttl: 120,
          password: "new-secret",
          lastUpdate: "2026-12-18T08:59:00.000Z",
        }),
      ],
      logs: [
        ...SAMPLE.logs,
        {
          id: 3,
          hostId: 1,
          ok: true,
          message: "Updated",
          sentIp: "not an address",
          callerIp: "bad",
          at: "2026-12-18T08:59:00.000Z",
          userAgent: "curl/8.5.0",
        },
      ],
    });

    expect(plan.hosts).toEqual([
      expect.objectContaining({ kind: "update", ttl: 120, address: ip("9.9.9.99") }),
    ]);
    expect(result).toMatchObject({ hostsUpdated: 1, logsImported: 1 });
    const updated = repositories.hosts.findById(home?.id as number);
    expect(updated).toMatchObject({
      ttl: 120,
      ipv4: ip("9.9.9.99"),
      ipv4UpdatedAt: "2026-12-18T08:59:00.000Z",
      ipv6: ip("2001:db8::1"),
    });
    expect(await fastHasher.verify(updated?.updateSecretHash as string, "new-secret")).toBe(true);
    expect(
      events()
        .slice(before)
        .map((event) => [event.type, event.data]),
    ).toEqual([
      [
        "host.updated",
        {
          fqdn: "home.dyndns.example.com",
          changes: { ttl: { old: 60, new: 120 } },
          actor: { type: "system" },
        },
      ],
      [
        "host.ip_changed",
        {
          fqdn: "home.dyndns.example.com",
          ttl: 120,
          ipv4: { old: "9.9.9.10", new: "9.9.9.99" },
          ipv6: { old: "2001:db8::1", new: "2001:db8::1" },
          source: "legacy-import",
          callerIp: null,
          userAgent: null,
        },
      ],
    ]);
    expect(repositories.auditLog.list({ limit: 3 }).map((entry) => entry.action)).toEqual([
      "legacy.imported",
      "host.secret_regenerated",
      "host.updated",
    ]);
    expect(
      repositories.updateLog.listRecent({ limit: 10 }).find((e) => e.message === "legacy: Updated"),
    ).toMatchObject({
      sentIpv4: null,
      sentIpv6: null,
      callerIp: null,
    });
    expect(repositories.settings.get(LAST_LOG_ID_KEY)).toBe("3");
  });

  it("updates an IPv6 address and only the password", async () => {
    const { run, events, repositories } = setup();
    await run(SAMPLE);
    const before = events().length;

    await run({
      ...SAMPLE,
      hosts: [
        host({
          id: 2,
          hostname: "office",
          ip: "2001:db8::20",
          ttl: 300,
          userName: "office",
          password: "office-secret",
          lastUpdate: "2026-12-18T08:00:00.000Z",
        }),
        host({ password: "changed", ip: null }),
      ],
    });

    const office = repositories.hosts.findByFqdn("office.dyndns.example.com");
    expect(office?.ipv6).toEqual(ip("2001:db8::20"));
    expect(office?.ipv6UpdatedAt).toBe("2026-12-18T08:00:00.000Z");
    expect(
      events()
        .slice(before)
        .map((event) => event.type),
    ).toEqual(["host.ip_changed"]);
    const home = repositories.hosts.findByFqdn("home.dyndns.example.com");
    expect(await fastHasher.verify(home?.updateSecretHash as string, "changed")).toBe(true);
    expect(home?.ipv4).toEqual(ip("9.9.9.10"));
  });

  it("fills in an address family the host did not have", async () => {
    const { run, events, repositories } = setup();
    await run(SAMPLE);

    await run({
      ...SAMPLE,
      hosts: [
        SAMPLE.hosts[0] as LegacyHost,
        { ...(SAMPLE.hosts[1] as LegacyHost), ip: "9.9.9.30", lastUpdate: null },
      ],
    });

    expect(repositories.hosts.findByFqdn("office.dyndns.example.com")).toMatchObject({
      ipv4: ip("9.9.9.30"),
      ipv4UpdatedAt: "2026-12-18T09:00:00.000Z",
      ipv6: ip("2001:db8::10"),
    });
    expect(events().at(-1)?.data).toMatchObject({
      ipv4: { old: null, new: "9.9.9.30" },
      ipv6: { old: "2001:db8::10", new: "2001:db8::10" },
    });
  });
});

describe("LegacyImportService, newer data here wins", () => {
  it("keeps an address reported here later and an update secret made here", async () => {
    const { run, repositories, clock, events } = setup();
    await run(SAMPLE);
    const home = repositories.hosts.findByFqdn("home.dyndns.example.com") as Host;
    clock.advance(60_000);
    repositories.hosts.setAddresses(home.id, { ipv4: ip("9.9.9.50") });
    repositories.transaction(() => {
      repositories.hosts.update(home.id, { updateSecretHash: "$argon2id$made-here" });
      audit(repositories.auditLog, SYSTEM, "host.secret_regenerated", "host", home.id);
    });
    const before = events().length;

    const { plan, result } = await run({
      ...SAMPLE,
      hosts: [
        host({ ip: "9.9.9.40", lastUpdate: "2026-12-18T08:00:00.000Z", password: "other" }),
        { ...(SAMPLE.hosts[1] as LegacyHost), ip: "2001:db8::99", lastUpdate: null },
      ],
    });

    expect(plan.notes).toEqual([
      "host home.dyndns.example.com: the update secret was changed here, kept",
      "host home.dyndns.example.com: the address here is newer than the legacy one, kept",
      "host office.dyndns.example.com: the address here is newer than the legacy one, kept",
    ]);
    expect(result.hostsUpdated).toBe(0);
    expect(repositories.hosts.findById(home.id)).toMatchObject({
      ipv4: ip("9.9.9.50"),
      updateSecretHash: "$argon2id$made-here",
    });
    expect(events()).toHaveLength(before);
  });

  it("allows private addresses when a newer legacy address is not public", async () => {
    const { run, repositories, events } = setup();
    await run(SAMPLE);

    const { plan } = await run({
      ...SAMPLE,
      hosts: [host({ ip: "192.168.1.10", lastUpdate: "2026-12-18T08:00:00.000Z" })],
    });

    expect(plan.hosts[0]).toMatchObject({ kind: "update", allowPrivateIps: true, ttl: null });
    expect(repositories.hosts.findByFqdn("home.dyndns.example.com")).toMatchObject({
      ipv4: ip("192.168.1.10"),
      allowPrivateIps: true,
    });
    expect(events().at(-2)?.data).toEqual({
      fqdn: "home.dyndns.example.com",
      changes: { allowPrivateIps: { old: false, new: true } },
      actor: { type: "system" },
    });

    const again = await run({
      ...SAMPLE,
      hosts: [host({ ip: "192.168.1.11", lastUpdate: "2026-12-18T08:30:00.000Z" })],
    });
    expect(again.plan.hosts[0]).toMatchObject({ kind: "update", allowPrivateIps: null });
  });

  it("applies nothing while a domain lacks its zone", async () => {
    const { service, repositories } = setup();
    const plan = await service.plan(SAMPLE, { zones: new Map(), provider: "hetzner" });

    expect(plan.missingZones).toEqual(["dyndns.example.com"]);
    expect(() => service.apply(plan)).toThrow(
      new ValidationError(
        "give the DNS zone of dyndns.example.com with --zone <domain>=<zone>; nothing was imported",
      ),
    );
    expect(repositories.updateLog.listRecent({ limit: 10 })).toEqual([]);
    expect(repositories.settings.get(LAST_LOG_ID_KEY)).toBeNull();
  });
});

describe("LegacyImportService, notes", () => {
  it("skips what cannot be imported and says why", async () => {
    const { service, repositories } = setup();
    const other = seedDomain(repositories, { fqdn: "other.example.com", zone: "example.com" });
    seedHost(repositories, { domainId: other.id, hostname: "taken", updateUsername: "taken-user" });
    repositories.cnames.create({
      domainId: other.id,
      hostname: "alias",
      targetHostId: repositories.hosts.list()[0]?.id as number,
      ttl: 60,
    });

    const plan = await service.plan(
      {
        hosts: [
          host({ id: 1, domain: "bad..domain" }),
          host({ id: 2, domain: "nozone.example.org" }),
          host({ id: 3, domain: "wrong.example.net" }),
          host({ id: 4, hostname: "-bad-" }),
          host({ id: 5, hostname: "nopass", userName: "nopass", password: "" }),
          host({ id: 6, hostname: "nopass2", userName: "nopass2", password: null }),
          host({ id: 7, hostname: "weird", userName: "with space" }),
          host({ id: 8, hostname: "dupe", userName: "taken-user" }),
          host({ id: 9, hostname: "alias", domain: "other.example.com", userName: "alias" }),
          host({ id: 10, hostname: "badip", userName: "badip", ip: "<ipaddr>", ttl: 10 }),
          host({ id: 11, hostname: "noip", userName: "noip", ip: " ", ttl: 999_999 }),
          host({ id: 12, hostname: "taken", domain: "other.example.com", userName: "legacy-name" }),
          host({
            id: 13,
            hostname: "x".repeat(63),
            domain: `${"y".repeat(63)}.${"z".repeat(63)}.${"w".repeat(63)}.example.com`,
            userName: "long",
          }),
          host({ id: 14, hostname: "nouser", userName: null }),
          host({ id: 15, hostname: "NOIP", userName: "noip-again" }),
          host({ id: 16, hostname: "fresh", userName: "noip" }),
        ],
        cnames: [
          { id: 1, hostname: "orphan", targetId: 99, ttl: 60 },
          { id: 2, hostname: "nothing", targetId: null, ttl: 60 },
          { id: 3, hostname: "-bad-", targetId: 10, ttl: 60 },
          { id: 4, hostname: "badip", targetId: 11, ttl: 60 },
          { id: 5, hostname: "fine", targetId: 10, ttl: 5 },
          { id: 6, hostname: "fine", targetId: 11, ttl: null },
        ],
        logs: [],
      },
      {
        zones: new Map([
          ["dyndns.example.com", "example.com"],
          ["wrong.example.net", "example.com"],
          [`${"y".repeat(63)}.${"z".repeat(63)}.${"w".repeat(63)}.example.com`, "example.com"],
        ]),
        provider: "hetzner",
      },
    );

    expect(plan.notes).toEqual([
      'host 1 (home): invalid domain "bad..domain", skipped',
      "domain nozone.example.org: no zone given (--zone nozone.example.org=<zone>), its 1 host(s) skipped",
      'domain wrong.example.net: "example.com" is not a zone containing it, its 1 host(s) skipped',
      "host 4 (-bad-): invalid name, skipped",
      "host nopass.dyndns.example.com: no update password, skipped",
      "host nopass2.dyndns.example.com: no update password, skipped",
      'host weird.dyndns.example.com: unusable update username "with space", skipped',
      "host dupe.dyndns.example.com: the update username taken-user is used by another host, skipped",
      'host badip.dyndns.example.com: invalid address "<ipaddr>" not imported',
      "host badip.dyndns.example.com: TTL 10 → 60",
      "host noip.dyndns.example.com: TTL 999999 → 86400",
      'host nouser.dyndns.example.com: unusable update username "", skipped',
      "host 15 (noip.dyndns.example.com): listed more than once, skipped",
      "host fresh.dyndns.example.com: the update username noip is used by another host, skipped",
      "host alias.other.example.com: the name is used by a CNAME, skipped",
      "host taken.other.example.com: the update username differs from the legacy one, left as it is",
      "host taken.other.example.com: the update secret was changed here, kept",
      `host 13 (${"x".repeat(63)}): invalid name, skipped`,
      "CNAME 1 (orphan): target host not imported, skipped",
      "CNAME 2 (nothing): target host not imported, skipped",
      "CNAME 3 (-bad-): invalid name, skipped",
      "CNAME badip.dyndns.example.com: the name is used by a host, skipped",
      "CNAME fine.dyndns.example.com: TTL 5 → 60",
      "CNAME fine.dyndns.example.com: the name is used by a host, skipped",
    ]);
    expect(plan.hosts.map((item) => `${item.kind} ${item.fqdn}`)).toEqual([
      "create badip.dyndns.example.com",
      "create noip.dyndns.example.com",
      "update taken.other.example.com",
    ]);
    expect(plan.hosts[0]).toMatchObject({ address: null, addressAt: null });
  });

  it("leaves an existing CNAME alone and notes a different target", async () => {
    const { run, repositories } = setup();
    await run(SAMPLE);

    const moved = await run({
      ...SAMPLE,
      cnames: [{ id: 1, hostname: "www", targetId: 2, ttl: 60 }],
    });
    expect(moved.plan.notes).toEqual([
      "CNAME www.dyndns.example.com: exists with another target, left as it is",
    ]);
    expect(moved.result.cnamesCreated).toBe(0);
    expect(repositories.cnames.findByFqdn("www.dyndns.example.com")?.targetHostId).toBe(
      repositories.hosts.findByFqdn("home.dyndns.example.com")?.id,
    );
  });

  it("does not attribute log entries of hosts that were not imported", async () => {
    const { run, repositories } = setup();

    await run({
      hosts: [host({ password: "" })],
      cnames: [],
      logs: [
        { ...(SAMPLE.logs[0] as LegacyData["logs"][number]), hostId: 1 },
        { ...(SAMPLE.logs[1] as LegacyData["logs"][number]), hostId: null },
      ],
    });

    expect(repositories.updateLog.listRecent({ limit: 10 }).map((entry) => entry.hostId)).toEqual([
      null,
      null,
    ]);
  });
});

describe("LegacyImportService, copies of the update secrets", () => {
  const copyOf = (value: Host | null) =>
    value?.updateSecretEnc === null || value === null
      ? null
      : BOX.open(value.updateSecretEnc, UPDATE_SECRET_CONTEXT);

  it("stores no copy without an app secret", async () => {
    const { run, repositories } = setup();
    await run(SAMPLE);

    expect(repositories.hosts.findByFqdn("home.dyndns.example.com")?.updateSecretEnc).toBeNull();
  });

  it("stores an encrypted copy of each imported password", async () => {
    const { run, repositories } = setup({ withBox: true });
    const { plan } = await run(SAMPLE);

    expect(plan.hosts[0]).toMatchObject({ kind: "create", secretEnc: expect.any(String) });
    expect(copyOf(repositories.hosts.findByFqdn("home.dyndns.example.com"))).toBe("home-secret");
    expect(copyOf(repositories.hosts.findByFqdn("office.dyndns.example.com"))).toBe(
      "office-secret",
    );
  });

  it("adds the missing copy of a matching password, and replaces it with a new password", async () => {
    const first = setup();
    await first.run(SAMPLE);
    const withBox = new LegacyImportService({
      repositories: first.repositories,
      passwordHasher: fastHasher,
      clock: first.clock,
      newId: () => "01JFQ7Z3K2M8X4N6P9R1S99999",
      secretBox: BOX,
    });

    const plan = await withBox.plan(SAMPLE, OPTIONS);
    expect(plan.hosts).toEqual([
      expect.objectContaining({ kind: "update", secretHash: null, secretEnc: expect.any(String) }),
      expect.objectContaining({ kind: "update", secretHash: null, secretEnc: expect.any(String) }),
    ]);
    withBox.apply(plan);
    const home = first.repositories.hosts.findByFqdn("home.dyndns.example.com");
    expect(copyOf(home)).toBe("home-secret");
    expect(first.repositories.auditLog.list({ limit: 1 })[0]?.action).not.toBe(
      "host.secret_regenerated",
    );
    expect((await withBox.plan(SAMPLE, OPTIONS)).hosts.map((item) => item.kind)).toEqual([
      "unchanged",
      "unchanged",
    ]);

    withBox.apply(
      await withBox.plan({ ...SAMPLE, hosts: [host({ password: "changed" })] }, OPTIONS),
    );
    expect(copyOf(first.repositories.hosts.findByFqdn("home.dyndns.example.com"))).toBe("changed");
  });
});
