import { describe, expect, it } from "vitest";
import { createTestDatabase, ip, seedDomain, seedHost } from "../../test/helpers/database.js";
import { createFakeProvider } from "../../test/helpers/dns.js";
import { createTestLogger } from "../../test/helpers/logger.js";
import type { DnsProviderName } from "../domain/entities.js";
import { type AnyDomainEvent, createEvent, type EventType } from "../domain/events.js";
import type { RecordSet } from "../domain/records.js";
import { affectedNames, DnsSyncError, DnsSyncService, type ProviderMode } from "./dns-sync.js";
import { ProviderError } from "./errors.js";
import type { DnsProvider, RecordKey } from "./ports.js";

const ZONE = "example.com";
const HOME = "home.dyndns.example.com";

function setup({
  mode = "live" as ProviderMode,
  configured = ["hetzner", "dry-run"] as DnsProviderName[],
} = {}) {
  const { repositories, clock, db } = createTestDatabase();
  const hetzner = createFakeProvider();
  const dryRun = createFakeProvider();
  const all: Record<DnsProviderName, DnsProvider> = {
    hetzner: hetzner.provider,
    "dry-run": { ...dryRun.provider, persistent: false },
  };
  const providers = new Map(configured.map((name) => [name, all[name]] as const));
  const { logger, entries } = createTestLogger();
  let n = 0;
  const newId = () => `01JFQ7Z3K2M8X4N6P9R1S5T${String(n++).padStart(3, "0")}`;
  const service = new DnsSyncService({ repositories, providers, mode, clock, newId, logger });
  const context = { now: () => clock.now(), newId };
  const touched = (fqdn: string): AnyDomainEvent =>
    createEvent("host.deleted", { fqdn, actor: { type: "system" } }, context);
  const state = (recordName: string, recordType: RecordKey["recordType"] = "A") =>
    repositories.syncState.find({ provider: "hetzner", recordName, recordType });
  const events = () =>
    db
      .all("SELECT payload FROM outbox_events ORDER BY seq")
      .map((row) => JSON.parse(row["payload"] as string) as AnyDomainEvent);
  return {
    repositories,
    clock,
    hetzner,
    dryRun,
    service,
    entries,
    context,
    touched,
    state,
    events,
  };
}

const a = (name: string, value: string, ttl = 60): RecordSet => ({
  name,
  type: "A",
  ttl,
  values: [value],
});

describe("affectedNames", () => {
  const context = { now: () => 0, newId: () => "01JFQ7Z3K2M8X4N6P9R1S5T7V0" };
  const actor = { type: "system" } as const;

  it.each<[EventType, unknown, string[]]>([
    [
      "host.ip_changed",
      {
        fqdn: HOME,
        ttl: 60,
        ipv4: { old: null, new: "9.9.9.9" },
        ipv6: { old: null, new: null },
        source: "update-api",
        callerIp: null,
        userAgent: null,
      },
      [HOME],
    ],
    ["host.created", { fqdn: HOME, ttl: 60, ipv4: null, ipv6: null, actor }, [HOME]],
    ["host.updated", { fqdn: HOME, changes: { ttl: { old: 60, new: 300 } }, actor }, [HOME]],
    ["host.deleted", { fqdn: HOME, actor }, [HOME]],
    [
      "cname.created",
      { fqdn: "www.example.com", target: HOME, ttl: 60, actor },
      ["www.example.com"],
    ],
    ["cname.deleted", { fqdn: "www.example.com", target: HOME, actor }, ["www.example.com"]],
    [
      "sync.failed",
      { fqdn: HOME, recordType: "A", provider: "hetzner", error: "x", attempts: 1 },
      [],
    ],
    ["webhook.test", { message: "hi" }, []],
  ])("%s → %j", (type, data, names) => {
    expect(affectedNames(createEvent(type, data as never, context) as AnyDomainEvent)).toEqual(
      names,
    );
  });
});

describe("DnsSyncService.syncEvent", () => {
  it("writes the host's record sets and records them as synced", async () => {
    const { repositories, hetzner, service, touched, state, entries } = setup();
    seedDomain(repositories, { allowWildcard: true });
    seedHost(repositories, { hostname: "home", ipv4: ip("9.9.9.9"), ipv6: ip("2001:db8::1") });

    await service.syncEvent(touched(HOME));

    expect(hetzner.state(ZONE)).toEqual([
      { ...a(`*.${HOME}`, "9.9.9.9") },
      { name: `*.${HOME}`, type: "AAAA", ttl: 60, values: ["2001:db8::1"] },
      a(HOME, "9.9.9.9"),
      { name: HOME, type: "AAAA", ttl: 60, values: ["2001:db8::1"] },
    ]);
    expect(state(HOME)).toMatchObject({
      zone: ZONE,
      status: "synced",
      desiredValue: "9.9.9.9 (ttl 60)",
      syncedValue: "9.9.9.9 (ttl 60)",
    });
    expect(entries).toContainEqual(
      expect.objectContaining({
        level: "info",
        msg: "dns record set written",
        provider: "hetzner",
        zone: ZONE,
        name: HOME,
        type: "A",
        value: "9.9.9.9 (ttl 60)",
      }),
    );
  });

  it("does nothing for record sets that are already synced", async () => {
    const { repositories, hetzner, service, touched } = setup();
    seedHost(repositories, { hostname: "home", ipv4: ip("9.9.9.9") });
    await service.syncEvent(touched(HOME));
    hetzner.calls.length = 0;

    await service.syncEvent(touched(HOME));

    expect(hetzner.calls).toEqual([]);
  });

  it("ignores events that do not touch DNS", async () => {
    const { hetzner, service, context } = setup();

    await service.syncEvent(createEvent("webhook.test", { message: "hi" }, context));

    expect(hetzner.calls).toEqual([]);
  });

  it("deletes record sets that are no longer wanted and forgets them", async () => {
    const { repositories, hetzner, service, touched, state, entries } = setup();
    const host = seedHost(repositories, {
      hostname: "home",
      ipv4: ip("9.9.9.9"),
      ipv6: ip("2001:db8::1"),
    });
    await service.syncEvent(touched(HOME));

    repositories.hosts.setAddresses(host.id, { ipv6: null });
    await service.syncEvent(touched(HOME));
    expect(hetzner.state(ZONE)).toEqual([a(HOME, "9.9.9.9")]);
    expect(state(HOME, "AAAA")).toBeNull();
    expect(entries).toContainEqual(
      expect.objectContaining({ msg: "dns record set deleted", name: HOME, type: "AAAA" }),
    );

    repositories.hosts.delete(host.id);
    await service.syncEvent(touched(HOME));
    expect(hetzner.state(ZONE)).toEqual([]);
    expect(repositories.syncState.listByZone("hetzner", ZONE)).toEqual([]);
  });

  it("deletes the old records before creating a CNAME of the same name", async () => {
    const { repositories, hetzner, service, touched } = setup();
    const host = seedHost(repositories, { hostname: "home", ipv4: ip("9.9.9.9") });
    const office = seedHost(repositories, { hostname: "office", ipv4: ip("1.1.1.1") });
    await service.syncEvent(touched(HOME));
    hetzner.calls.length = 0;

    repositories.hosts.delete(host.id);
    repositories.cnames.create({
      domainId: host.domainId,
      hostname: "home",
      targetHostId: office.id,
      ttl: 300,
    });
    await service.syncEvent(touched(HOME));

    expect(hetzner.calls).toEqual([
      { op: "remove", zone: ZONE, name: HOME, type: "A" },
      {
        op: "upsert",
        zone: ZONE,
        recordSet: { name: HOME, type: "CNAME", ttl: 300, values: [office.fqdn] },
      },
    ]);
  });

  it("syncs CNAMEs including their wildcard", async () => {
    const { repositories, hetzner, service, touched } = setup();
    seedDomain(repositories, { allowWildcard: true });
    const target = seedHost(repositories, { hostname: "home" });
    repositories.cnames.create({
      domainId: target.domainId,
      hostname: "www",
      targetHostId: target.id,
      ttl: 60,
    });

    await service.syncEvent(touched("www.dyndns.example.com"));

    expect(hetzner.state(ZONE).map((set) => `${set.name} ${set.type} ${set.values}`)).toEqual([
      `*.www.dyndns.example.com CNAME ${HOME}`,
      `www.dyndns.example.com CNAME ${HOME}`,
    ]);
  });

  it("keeps going after a failure, records it and reports every failure", async () => {
    const { repositories, hetzner, service, touched, state, entries } = setup();
    seedHost(repositories, { hostname: "home", ipv4: ip("9.9.9.9"), ipv6: ip("2001:db8::1") });
    hetzner.failNext(1, new ProviderError("HTTP 429", { retryAfterMs: 30_000 }));

    const error = await service.syncEvent(touched(HOME)).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DnsSyncError);
    expect(error).toMatchObject({
      message: `${HOME} A: HTTP 429`,
      retryAfterMs: 30_000,
      failures: [
        { key: { provider: "hetzner", recordName: HOME, recordType: "A" }, message: "HTTP 429" },
      ],
    });
    expect(state(HOME)).toMatchObject({ status: "failed", lastError: "HTTP 429" });
    expect(state(HOME, "AAAA")).toMatchObject({ status: "synced" });
    expect(entries).toContainEqual(
      expect.objectContaining({ level: "warn", msg: "dns sync failed", error: "HTTP 429" }),
    );

    await service.syncEvent(touched(HOME));
    expect(state(HOME)).toMatchObject({ status: "synced", lastError: null });
  });

  it("reports the longest wait any provider asked for", async () => {
    const { repositories, hetzner, service, touched } = setup();
    seedDomain(repositories, { allowWildcard: true });
    seedHost(repositories, { hostname: "home", ipv4: ip("9.9.9.9") });
    hetzner.failNext(1, new ProviderError("slow", { retryAfterMs: 5000 }));
    hetzner.failNext(1, new Error("plain failure"));

    await expect(service.syncEvent(touched(HOME))).rejects.toMatchObject({
      retryAfterMs: 5000,
      failures: [{ message: "slow" }, { message: "plain failure" }],
    });

    hetzner.failNext(2, new ProviderError("fast", { retryAfterMs: 1000 }));
    await expect(service.syncEvent(touched(HOME))).rejects.toMatchObject({ retryAfterMs: 1000 });
  });

  it("reports non-Error failures by their text", async () => {
    const { repositories, hetzner, service, touched } = setup();
    seedHost(repositories, { hostname: "home", ipv4: ip("9.9.9.9") });
    hetzner.failNext(1, "string failure" as never);

    await expect(service.syncEvent(touched(HOME))).rejects.toMatchObject({
      retryAfterMs: undefined,
      failures: [{ message: "string failure" }],
    });
  });

  it("fails record sets of a provider that is not configured", async () => {
    const { repositories, service, touched } = setup({ configured: ["dry-run"] });
    seedHost(repositories, { hostname: "home", ipv4: ip("9.9.9.9") });

    await expect(service.syncEvent(touched(HOME))).rejects.toThrow(
      `${HOME} A: provider hetzner is not configured`,
    );
  });

  it("sends everything to the dry-run provider in dry-run mode", async () => {
    const { repositories, hetzner, dryRun, service, touched } = setup({
      mode: "dry-run",
      configured: ["dry-run"],
    });
    seedHost(repositories, { hostname: "home", ipv4: ip("9.9.9.9") });

    await service.syncEvent(touched(HOME));

    expect(dryRun.state(ZONE)).toEqual([a(HOME, "9.9.9.9")]);
    expect(hetzner.calls).toEqual([]);
    expect(
      repositories.syncState.find({ provider: "dry-run", recordName: HOME, recordType: "A" }),
    ).toMatchObject({ status: "synced" });
  });

  it("leaves records of providers that are not configured and rows without a zone alone", async () => {
    const { repositories, hetzner, dryRun, service, touched } = setup({
      mode: "dry-run",
      configured: ["dry-run"],
    });
    repositories.syncState.setDesired(
      { provider: "hetzner", recordName: HOME, recordType: "A" },
      ZONE,
      "x",
    );
    repositories.syncState.markSynced(
      { provider: "dry-run", recordName: HOME, recordType: "AAAA" },
      "2001:db8::1 (ttl 60)",
    );

    await service.syncEvent(touched(HOME));

    expect([...hetzner.calls, ...dryRun.calls]).toEqual([]);
    expect(repositories.syncState.listByName(HOME)).toHaveLength(2);
  });

  it("stops and rethrows when aborted, without recording a failure", async () => {
    const { repositories, hetzner, service, touched, state } = setup();
    seedHost(repositories, { hostname: "home", ipv4: ip("9.9.9.9") });
    const controller = new AbortController();
    const reason = new Error("stopping");
    controller.abort(reason);
    hetzner.failNext(1, reason);

    await expect(service.syncEvent(touched(HOME), controller.signal)).rejects.toBe(reason);
    expect(state(HOME)).toMatchObject({ status: "pending", lastError: null });
  });
});

describe("DnsSyncService.handler", () => {
  it("syncs events and turns failures into sync.failed events when given up", async () => {
    const { repositories, hetzner, service, touched } = setup();
    seedHost(repositories, { hostname: "home", ipv4: ip("9.9.9.9") });
    const handler = service.handler();
    hetzner.failNext(1, new ProviderError("HTTP 503"));

    const error = await handler
      .handle(touched(HOME), new AbortController().signal)
      .catch((e: unknown) => e);

    expect(handler.name).toBe("dns");
    const followUps = handler.giveUp?.(touched(HOME), error, 10) ?? [];
    expect(followUps).toEqual([
      expect.objectContaining({
        type: "sync.failed",
        data: {
          fqdn: HOME,
          recordType: "A",
          provider: "hetzner",
          error: "HTTP 503",
          attempts: 10,
        },
      }),
    ]);
    expect(handler.giveUp?.(touched(HOME), new Error("bug"), 10)).toEqual([]);
  });
});

describe("DnsSyncService.reconcile", () => {
  it("adopts existing records and leaves foreign records alone", async () => {
    const { repositories, hetzner, service, state, events } = setup();
    seedHost(repositories, { hostname: "home", ipv4: ip("9.9.9.9") });
    hetzner.tamper(ZONE, a(HOME, "1.1.1.1", 300));
    hetzner.tamper(ZONE, a("www.example.com", "203.0.113.1"));

    const report = await service.reconcile();

    expect(report).toEqual({ zones: 1, changes: 1, drift: 0, failures: 0 });
    expect(hetzner.state(ZONE)).toEqual([a(HOME, "9.9.9.9"), a("www.example.com", "203.0.113.1")]);
    expect(state(HOME)).toMatchObject({ status: "synced" });
    expect(events()).toEqual([]);
  });

  it("only lists zones that are already in sync", async () => {
    const { repositories, hetzner, service, touched, state } = setup();
    seedHost(repositories, { hostname: "home", ipv4: ip("9.9.9.9") });
    await service.syncEvent(touched(HOME));
    hetzner.calls.length = 0;

    expect(await service.reconcile()).toEqual({ zones: 1, changes: 0, drift: 0, failures: 0 });
    expect(hetzner.calls).toEqual([{ op: "list", zone: ZONE }]);
    expect(state(HOME)).toMatchObject({ status: "synced" });
  });

  it("marks pending records as synced when the provider already has them", async () => {
    const { repositories, hetzner, service, state } = setup();
    seedHost(repositories, { hostname: "home", ipv4: ip("9.9.9.9") });
    repositories.syncState.setDesired(
      { provider: "hetzner", recordName: HOME, recordType: "A" },
      ZONE,
      "9.9.9.9 (ttl 60)",
    );
    hetzner.tamper(ZONE, a(HOME, "9.9.9.9"));

    await service.reconcile();

    expect(state(HOME)).toMatchObject({ status: "synced", syncedValue: "9.9.9.9 (ttl 60)" });
  });

  it("fixes drift in synced records and reports it", async () => {
    const { repositories, hetzner, service, touched, events, entries } = setup();
    seedHost(repositories, { hostname: "home", ipv4: ip("9.9.9.9"), ipv6: ip("2001:db8::1") });
    await service.syncEvent(touched(HOME));
    hetzner.tamper(ZONE, a(HOME, "9.9.9.9", 3600));
    await hetzner.provider.remove(ZONE, HOME, "AAAA");

    const report = await service.reconcile();

    expect(report).toEqual({ zones: 1, changes: 2, drift: 2, failures: 0 });
    expect(hetzner.state(ZONE)).toHaveLength(2);
    expect(events().map((e) => e.data)).toEqual([
      {
        fqdn: HOME,
        recordType: "A",
        expected: ["9.9.9.9"],
        expectedTtl: 60,
        actual: ["9.9.9.9"],
        actualTtl: 3600,
      },
      {
        fqdn: HOME,
        recordType: "AAAA",
        expected: ["2001:db8::1"],
        expectedTtl: 60,
        actual: [],
        actualTtl: null,
      },
    ]);
    expect(entries).toContainEqual(
      expect.objectContaining({
        level: "warn",
        msg: "dns drift detected",
        name: HOME,
        type: "AAAA",
        expected: "2001:db8::1 (ttl 60)",
        actual: null,
      }),
    );
  });

  it("reports a record set that should not exist but does", async () => {
    const { repositories, hetzner, service, events } = setup();
    seedDomain(repositories);
    const key: RecordKey = { provider: "hetzner", recordName: HOME, recordType: "A" };
    repositories.syncState.setDesired(key, ZONE, null);
    hetzner.tamper(ZONE, a(HOME, "6.6.6.6"));

    expect(await service.reconcile()).toMatchObject({ changes: 1, drift: 1 });
    expect(hetzner.state(ZONE)).toEqual([]);
    expect(events().map((e) => e.data)).toEqual([
      {
        fqdn: HOME,
        recordType: "A",
        expected: [],
        expectedTtl: null,
        actual: ["6.6.6.6"],
        actualTtl: 60,
      },
    ]);
    expect(repositories.syncState.find(key)).toBeNull();
  });

  it("includes the CNAMEs of the zone", async () => {
    const { repositories, hetzner, service } = setup();
    const org = seedDomain(repositories, { fqdn: "dyndns.example.org", zone: "example.org" });
    const com = seedDomain(repositories);
    const home = seedHost(repositories, { domainId: com.id, hostname: "home" });
    for (const domain of [org, com]) {
      repositories.cnames.create({
        domainId: domain.id,
        hostname: "www",
        targetHostId: home.id,
        ttl: 60,
      });
    }
    await service.reconcile();

    expect(hetzner.state("example.org")).toEqual([
      { name: "www.dyndns.example.org", type: "CNAME", ttl: 60, values: [HOME] },
    ]);
    expect(hetzner.state(ZONE)).toEqual([
      { name: "www.dyndns.example.com", type: "CNAME", ttl: 60, values: [HOME] },
    ]);
  });

  it("reports no drift for a provider that forgets its state on restart", async () => {
    const { repositories, dryRun, service, touched, events } = setup({
      mode: "dry-run",
      configured: ["dry-run"],
    });
    seedHost(repositories, { hostname: "home", ipv4: ip("9.9.9.9") });
    await service.syncEvent(touched(HOME));
    await dryRun.provider.remove(ZONE, HOME, "A"); // what a restart looks like

    expect(await service.reconcile()).toEqual({ zones: 1, changes: 1, drift: 0, failures: 0 });
    expect(dryRun.state(ZONE)).toEqual([a(HOME, "9.9.9.9")]);
    expect(events()).toEqual([]);
  });

  it("does not report drift for changes that are still on their way", async () => {
    const { repositories, hetzner, service, touched, events } = setup();
    const host = seedHost(repositories, { hostname: "home", ipv4: ip("9.9.9.9") });
    await service.syncEvent(touched(HOME));
    repositories.hosts.setAddresses(host.id, { ipv4: ip("1.1.1.1") });

    expect(await service.reconcile()).toMatchObject({ changes: 1, drift: 0 });
    expect(hetzner.state(ZONE)).toEqual([a(HOME, "1.1.1.1")]);
    expect(events()).toEqual([]);
  });

  it("deletes tracked records that are no longer wanted, also of deleted domains", async () => {
    const { repositories, hetzner, service, touched } = setup();
    const domain = seedDomain(repositories, { fqdn: "dyndns.example.org", zone: "example.org" });
    const host = seedHost(repositories, {
      domainId: domain.id,
      hostname: "home",
      ipv4: ip("9.9.9.9"),
    });
    await service.syncEvent(touched("home.dyndns.example.org"));
    repositories.hosts.delete(host.id);
    repositories.domains.delete(domain.id);

    expect(await service.reconcile()).toEqual({ zones: 1, changes: 1, drift: 0, failures: 0 });
    expect(hetzner.state("example.org")).toEqual([]);
    expect(repositories.syncState.listZones("hetzner")).toEqual([]);
  });

  it("forgets tracked records that are already gone", async () => {
    const { repositories, hetzner, service } = setup();
    seedDomain(repositories);
    repositories.syncState.setDesired(
      { provider: "hetzner", recordName: HOME, recordType: "A" },
      ZONE,
      "9.9.9.9 (ttl 60)",
    );
    repositories.syncState.setDesired(
      { provider: "hetzner", recordName: HOME, recordType: "A" },
      ZONE,
      null,
    );

    expect(await service.reconcile()).toMatchObject({ changes: 0 });
    expect(hetzner.calls).toEqual([{ op: "list", zone: ZONE }]);
    expect(repositories.syncState.listByZone("hetzner", ZONE)).toEqual([]);
  });

  it("goes through every provider and zone and survives failing ones", async () => {
    const { repositories, hetzner, dryRun, service, entries } = setup();
    const org = seedDomain(repositories, { fqdn: "dyndns.example.org", zone: "example.org" });
    const test = seedDomain(repositories, {
      fqdn: "dyndns.example.net",
      zone: "example.net",
      provider: "dry-run",
    });
    seedHost(repositories, { domainId: org.id, hostname: "a", ipv4: ip("9.9.9.9") });
    seedHost(repositories, { domainId: org.id, hostname: "b", ipv4: ip("1.1.1.1") });
    seedHost(repositories, { domainId: test.id, hostname: "c", ipv4: ip("1.0.0.1") });
    seedDomain(repositories);
    hetzner.failNext(1, new ProviderError("HTTP 500"));

    const report = await service.reconcile();

    expect(report).toEqual({ zones: 3, changes: 3, drift: 0, failures: 1 });
    expect(hetzner.calls.filter((c) => c.op === "list").map((c) => c.zone)).toEqual([
      "example.com",
      "example.org",
    ]);
    expect(dryRun.state("example.net")).toEqual([a("c.dyndns.example.net", "1.0.0.1")]);
    expect(entries).toContainEqual(
      expect.objectContaining({
        level: "warn",
        msg: "reconciling zone failed",
        provider: "hetzner",
        zone: "example.com",
        error: "HTTP 500",
      }),
    );
  });

  it("counts record sets it could not write", async () => {
    const { repositories, hetzner, service, state } = setup();
    seedHost(repositories, { hostname: "home", ipv4: ip("9.9.9.9") });
    const list = hetzner.provider.list.bind(hetzner.provider);
    hetzner.provider.list = async (zone) => {
      const sets = await list(zone);
      hetzner.failNext(1, new ProviderError("HTTP 422"));
      return sets;
    };

    expect(await service.reconcile()).toEqual({ zones: 1, changes: 0, drift: 0, failures: 1 });
    expect(state(HOME)).toMatchObject({ status: "failed", lastError: "HTTP 422" });
  });

  it("stops when aborted", async () => {
    const { repositories, hetzner, service } = setup();
    seedDomain(repositories);
    const controller = new AbortController();
    controller.abort(new Error("stopping"));
    hetzner.failNext(1, new Error("aborted"));

    await expect(service.reconcile(controller.signal)).rejects.toThrow("aborted");
  });

  it("never overlaps with an event sync", async () => {
    const { repositories, hetzner, service, touched } = setup();
    seedHost(repositories, { hostname: "home", ipv4: ip("9.9.9.9") });
    const order: string[] = [];
    const upsert = hetzner.provider.upsert.bind(hetzner.provider);
    const list = hetzner.provider.list.bind(hetzner.provider);
    hetzner.provider.upsert = async (zone, set) => {
      order.push("upsert start");
      await new Promise((resolve) => setTimeout(resolve, 5));
      await upsert(zone, set);
      order.push("upsert end");
    };
    hetzner.provider.list = async (zone) => {
      order.push("list");
      return list(zone);
    };

    await Promise.all([service.syncEvent(touched(HOME)), service.reconcile()]);

    expect(order).toEqual(["upsert start", "upsert end", "list"]);
  });
});

describe("DnsSyncService domain events", () => {
  it("syncs every host and CNAME of an updated domain", async () => {
    const { repositories, hetzner, service, context } = setup();
    const domain = seedDomain(repositories);
    const home = seedHost(repositories, {
      domainId: domain.id,
      hostname: "home",
      ipv4: ip("9.9.9.9"),
    });
    repositories.cnames.create({
      domainId: domain.id,
      hostname: "www",
      targetHostId: home.id,
      ttl: 60,
    });
    const event = (fqdn: string) =>
      createEvent(
        "domain.updated",
        { fqdn, changes: { allowWildcard: { old: false, new: true } }, actor: { type: "system" } },
        context,
      );

    await service.syncEvent(event(domain.fqdn));
    await service.syncEvent(event("unknown.example.com"));

    expect(hetzner.state(ZONE).map((set) => `${set.name} ${set.type}`)).toEqual([
      `${HOME} A`,
      `www.dyndns.example.com CNAME`,
    ]);
  });
});

describe("DnsSyncService.compare", () => {
  it("reports matching, missing, different and extra record sets without changing anything", async () => {
    const { repositories, hetzner, service } = setup();
    const domain = seedDomain(repositories, { allowWildcard: true });
    const home = seedHost(repositories, {
      domainId: domain.id,
      hostname: "home",
      ipv4: ip("203.0.113.7"),
      ipv6: ip("2001:db8::7"),
    });
    seedHost(repositories, { domainId: domain.id, hostname: "office", ipv4: ip("203.0.113.8") });
    seedHost(repositories, { domainId: domain.id, hostname: "idle" });
    repositories.cnames.create({
      domainId: domain.id,
      hostname: "www",
      targetHostId: home.id,
      ttl: 300,
    });
    hetzner.tamper(ZONE, a(HOME, "203.0.113.7"));
    hetzner.tamper(ZONE, a("*.home.dyndns.example.com", "203.0.113.7"));
    hetzner.tamper(ZONE, a("office.dyndns.example.com", "198.51.100.1", 300));
    hetzner.tamper(ZONE, {
      name: "idle.dyndns.example.com",
      type: "AAAA",
      ttl: 60,
      values: ["2001:db8::99"],
    });
    hetzner.tamper(ZONE, a("unrelated.example.com", "198.51.100.2"));
    const before = hetzner.calls.length;

    const report = await service.compare();

    expect(report.failures).toEqual([]);
    expect(report.records.map((r) => [r.status, r.type, r.name, r.expected, r.actual])).toEqual([
      ["ok", "A", "*.home.dyndns.example.com", "203.0.113.7 (ttl 60)", "203.0.113.7 (ttl 60)"],
      ["missing", "AAAA", "*.home.dyndns.example.com", "2001:db8::7 (ttl 60)", null],
      ["missing", "A", "*.office.dyndns.example.com", "203.0.113.8 (ttl 60)", null],
      ["missing", "CNAME", "*.www.dyndns.example.com", "home.dyndns.example.com (ttl 300)", null],
      ["ok", "A", HOME, "203.0.113.7 (ttl 60)", "203.0.113.7 (ttl 60)"],
      ["missing", "AAAA", HOME, "2001:db8::7 (ttl 60)", null],
      ["extra", "AAAA", "idle.dyndns.example.com", null, "2001:db8::99 (ttl 60)"],
      [
        "different",
        "A",
        "office.dyndns.example.com",
        "203.0.113.8 (ttl 60)",
        "198.51.100.1 (ttl 300)",
      ],
      ["missing", "CNAME", "www.dyndns.example.com", "home.dyndns.example.com (ttl 300)", null],
    ]);
    expect(report.records[0]).toMatchObject({ provider: "hetzner", zone: ZONE });
    expect(hetzner.calls.slice(before)).toEqual([{ op: "list", zone: ZONE }]);
    expect(repositories.syncState.listByZone("hetzner", ZONE)).toEqual([]);
  });

  it("follows the provider mode and reports zones that cannot be read", async () => {
    const { repositories, hetzner, dryRun, service } = setup({ mode: "dry-run" });
    const first = seedDomain(repositories);
    const other = seedDomain(repositories, { fqdn: "other.example.org", zone: "example.org" });
    seedHost(repositories, { domainId: first.id, hostname: "a", ipv4: ip("203.0.113.1") });
    seedHost(repositories, { domainId: other.id, hostname: "b", ipv4: ip("203.0.113.2") });
    dryRun.failNext(1);

    const report = await service.compare();

    expect(report).toEqual({
      records: [
        {
          provider: "dry-run",
          zone: "example.org",
          name: "b.other.example.org",
          type: "A",
          status: "missing",
          expected: "203.0.113.2 (ttl 60)",
          actual: null,
        },
      ],
      failures: [{ provider: "dry-run", zone: "example.com", message: "HTTP 503" }],
    });
    expect(hetzner.calls).toEqual([]);
    expect(dryRun.calls).toEqual([
      { op: "list", zone: "example.com" },
      { op: "list", zone: "example.org" },
    ]);
  });

  it("stops when aborted", async () => {
    const { repositories, hetzner, service } = setup();
    seedDomain(repositories);
    const controller = new AbortController();
    controller.abort();
    hetzner.failNext(1, new Error("aborted"));

    await expect(service.compare(controller.signal)).rejects.toThrow("aborted");
  });
});
