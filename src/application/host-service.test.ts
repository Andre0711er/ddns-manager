import { describe, expect, it } from "vitest";
import { createTestDatabase, ip, seedDomain } from "../../test/helpers/database.js";
import { fastHasher } from "../../test/helpers/hasher.js";
import type { AnyDomainEvent } from "../domain/events.js";
import { createSecretBox } from "../infrastructure/crypto/secret-box.js";
import { SYSTEM, type UserActor } from "./actor.js";
import { ForbiddenError, NotFoundError, ValidationError } from "./errors.js";
import { HostService, SECRET_COPY_MESSAGES, UPDATE_SECRET_CONTEXT } from "./host-service.js";

async function setup() {
  const test = createTestDatabase();
  let n = 0;
  const service = new HostService({
    repositories: test.repositories,
    passwordHasher: fastHasher,
    newSecret: () => `Secret-${++n}`,
    clock: test.clock,
    newId: () => `01JFQ7Z3K2M8X4N6P9R1S${String(++n).padStart(5, "0")}`,
  });
  const domain = seedDomain(test.repositories);
  const owner = test.repositories.users.create({
    username: "owner",
    email: null,
    passwordHash: "$x",
    role: "user",
    mustChangePassword: false,
  });
  const ownerActor: UserActor = {
    kind: "user",
    userId: owner.id,
    username: "owner",
    role: "user",
    ip: null,
  };
  const stranger: UserActor = { ...ownerActor, userId: 999, username: "stranger" };
  const events = () =>
    test.db
      .all("SELECT payload FROM outbox_events ORDER BY seq")
      .map((row) => JSON.parse(row["payload"] as string) as AnyDomainEvent);
  const make = (hostname: string, extra: object = {}) =>
    service.create(SYSTEM, { domainId: domain.id, hostname, ...extra });
  return { ...test, service, domain, owner, ownerActor, stranger, events, make };
}

const fieldError = (field: string, message?: string) =>
  expect.objectContaining({
    name: "ValidationError",
    field,
    ...(message === undefined ? {} : { message }),
  });

describe("HostService.create", () => {
  it("creates a host with defaults, a hashed secret, an event and an audit entry", async () => {
    const { service, domain, events, repositories } = await setup();

    const { host, secret } = await service.create(SYSTEM, {
      domainId: domain.id,
      hostname: " Home ",
    });

    expect(secret).toBe("Secret-1");
    expect(host).toMatchObject({
      fqdn: "home.dyndns.example.com",
      ttl: domain.defaultTtl,
      updateUsername: "home",
      ipv4Enabled: true,
      ipv6Enabled: true,
      allowPrivateIps: false,
      ownerUserId: null,
      description: "",
      enabled: true,
    });
    expect(await fastHasher.verify(host.updateSecretHash, secret)).toBe(true);
    expect(events()).toEqual([
      expect.objectContaining({
        type: "host.created",
        data: { fqdn: host.fqdn, ttl: 60, ipv4: null, ipv6: null, actor: { type: "system" } },
      }),
    ]);
    expect(repositories.auditLog.list({ limit: 1 })[0]).toMatchObject({
      action: "host.created",
      diff: { fqdn: host.fqdn, updateUsername: "home", ownerUserId: null },
    });
  });

  it("takes all given settings", async () => {
    const { make, owner } = await setup();

    const { host } = await make("office", {
      ttl: 300,
      updateUsername: "office@example",
      ipv4Enabled: false,
      allowPrivateIps: true,
      ownerUserId: owner.id,
      description: " router ",
      enabled: false,
    });

    expect(host).toMatchObject({
      ttl: 300,
      updateUsername: "office@example",
      ipv4Enabled: false,
      allowPrivateIps: true,
      ownerUserId: owner.id,
      description: "router",
      enabled: false,
    });
  });

  it.each([
    [{ hostname: "two.labels" }, "hostname"],
    [{ hostname: "x".repeat(64) }, "hostname"],
    [{ hostname: "x".repeat(63), domain: "long" }, "hostname"],
    [{ domainId: 99 }, "domainId"],
    [{ ttl: 10 }, "ttl"],
    [{ updateUsername: "has space" }, "updateUsername"],
    [{ ownerUserId: 99 }, "ownerUserId"],
    [{ description: "x".repeat(501) }, "description"],
  ])("rejects %j", async (input, field) => {
    const { service, domain, repositories } = await setup();
    const long = repositories.domains.create({
      fqdn: `${"d".repeat(60)}.${"e".repeat(60)}.${"f".repeat(60)}.example.com`,
      provider: "hetzner",
      zone: "example.com",
      defaultTtl: 60,
      allowWildcard: false,
    });
    const { domain: which, ...rest } = input as { domain?: string };
    const domainId = which === "long" ? long.id : domain.id;

    await expect(service.create(SYSTEM, { domainId, hostname: "home", ...rest })).rejects.toThrow(
      fieldError(field),
    );
  });

  it("rejects names and update usernames that are taken", async () => {
    const { make, service, domain } = await setup();
    const { host } = await make("home");
    service.createCname(SYSTEM, { domainId: domain.id, hostname: "www", targetHostId: host.id });

    await expect(make("home")).rejects.toThrow(
      fieldError("hostname", "home.dyndns.example.com exists already"),
    );
    await expect(make("www")).rejects.toThrow(fieldError("hostname"));
    await expect(make("other", { updateUsername: "home" })).rejects.toThrow(
      fieldError("updateUsername", "another host uses this update username"),
    );
  });

  it("is for administrators only", async () => {
    const { service, domain, ownerActor } = await setup();

    await expect(
      service.create(ownerActor, { domainId: domain.id, hostname: "home" }),
    ).rejects.toThrow(ForbiddenError);
  });
});

describe("HostService visibility", () => {
  it("shows users only their own hosts and searches name, description and username", async () => {
    const { service, make, owner, ownerActor, stranger } = await setup();
    const { host: own } = await make("home", {
      ownerUserId: owner.id,
      description: "Cellar router",
    });
    await make("office");

    expect(service.list(SYSTEM).map((h) => h.hostname)).toEqual(["home", "office"]);
    expect(service.list(ownerActor).map((h) => h.hostname)).toEqual(["home"]);
    expect(service.list(SYSTEM, "CELLAR").map((h) => h.hostname)).toEqual(["home"]);
    expect(service.list(SYSTEM, "offi").map((h) => h.hostname)).toEqual(["office"]);
    expect(service.list(SYSTEM, "nothing")).toEqual([]);
    expect(service.get(ownerActor, own.id)).toEqual(own);
    expect(() => service.get(stranger, own.id)).toThrow(
      new NotFoundError(`host ${own.id} does not exist`),
    );
    expect(() => service.get(SYSTEM, 99)).toThrow(NotFoundError);
  });

  it("limits update log, sync problems and CNAMEs to the user's hosts", async () => {
    const { service, make, owner, ownerActor, repositories, domain } = await setup();
    const { host: own } = await make("home", { ownerUserId: owner.id });
    const { host: other } = await make("office");
    for (const hostId of [own.id, other.id, null]) {
      repositories.updateLog.append({
        hostId,
        result: "good",
        message: "",
        sentIpv4: null,
        sentIpv6: null,
        callerIp: null,
        userAgent: null,
      });
    }
    for (const fqdn of [own.fqdn, `*.${own.fqdn}`, other.fqdn]) {
      repositories.syncState.setDesired(
        { provider: "hetzner", recordName: fqdn, recordType: "A" },
        "example.com",
        "x",
      );
      repositories.syncState.markFailed(
        { provider: "hetzner", recordName: fqdn, recordType: "A" },
        "HTTP 500",
      );
    }
    service.createCname(SYSTEM, { domainId: domain.id, hostname: "www", targetHostId: own.id });
    service.createCname(SYSTEM, { domainId: domain.id, hostname: "mail", targetHostId: other.id });

    expect(service.updateLog(SYSTEM, { limit: 10 })).toHaveLength(3);
    expect(service.updateLog(ownerActor, { limit: 10 }).map((e) => e.hostId)).toEqual([own.id]);
    expect(
      service.updateLog(SYSTEM, { hostId: other.id, result: "good", beforeId: 99, limit: 10 }),
    ).toHaveLength(1);
    expect(() => service.updateLog(ownerActor, { hostId: other.id, limit: 10 })).toThrow(
      NotFoundError,
    );
    expect(service.failedSyncs(SYSTEM)).toHaveLength(3);
    expect(service.failedSyncs(ownerActor).map((s) => s.recordName)).toEqual([
      `*.${own.fqdn}`,
      own.fqdn,
    ]);
    expect(service.syncStatus(ownerActor, own.id)).toHaveLength(2);
    expect(service.listCnames(SYSTEM).map((c) => c.hostname)).toEqual(["mail", "www"]);
    expect(service.listCnames(ownerActor).map((c) => c.hostname)).toEqual(["www"]);
  });
});

describe("HostService.update", () => {
  it("records only real changes as event and audit entry", async () => {
    const { service, make, events, repositories } = await setup();
    const { host } = await make("home");

    service.update(SYSTEM, host.id, { ttl: 60, enabled: true });
    const updated = service.update(SYSTEM, host.id, {
      ttl: 300,
      ipv6Enabled: false,
      description: " new ",
      updateUsername: " home2 ",
      ownerUserId: null,
    });

    expect(updated).toMatchObject({
      ttl: 300,
      ipv6Enabled: false,
      description: "new",
      updateUsername: "home2",
    });
    expect(events().map((e) => e.type)).toEqual(["host.created", "host.updated"]);
    expect(events()[1]?.data).toEqual({
      fqdn: host.fqdn,
      changes: {
        ttl: { old: 60, new: 300 },
        updateUsername: { old: "home", new: "home2" },
        ipv6Enabled: { old: true, new: false },
        description: { old: "", new: "new" },
      },
      actor: { type: "system" },
    });
    expect(
      repositories.auditLog.list({ limit: 10 }).filter((e) => e.action === "host.updated"),
    ).toHaveLength(1);
  });

  it("lets users change harmless fields of their own hosts only", async () => {
    const { service, make, owner, ownerActor, events } = await setup();
    const { host } = await make("home", { ownerUserId: owner.id });

    expect(service.update(ownerActor, host.id, { ttl: 120, enabled: false }).ttl).toBe(120);
    expect(events().at(-1)?.data).toMatchObject({
      actor: { type: "user", id: owner.id, username: "owner" },
    });
    expect(() =>
      service.update(ownerActor, host.id, { allowPrivateIps: true, ownerUserId: null }),
    ).toThrow(new ForbiddenError("only administrators can change allowPrivateIps, ownerUserId"));
    expect(() =>
      service.update(ownerActor, host.id, { allowPrivateIps: undefined } as never),
    ).not.toThrow();
  });

  it("validates changes", async () => {
    const { service, make } = await setup();
    const { host } = await make("home");
    await make("office");

    expect(() => service.update(SYSTEM, host.id, { ttl: 5 })).toThrow(fieldError("ttl"));
    expect(() => service.update(SYSTEM, host.id, { updateUsername: "office" })).toThrow(
      fieldError("updateUsername"),
    );
    expect(() => service.update(SYSTEM, host.id, { ownerUserId: 99 })).toThrow(
      fieldError("ownerUserId"),
    );
    expect(() => service.update(SYSTEM, host.id, { description: "x".repeat(501) })).toThrow(
      fieldError("description"),
    );
    expect(service.update(SYSTEM, host.id, { updateUsername: "home" }).updateUsername).toBe("home");
  });

  it("turns constraint errors that slip past the checks into validation errors", async () => {
    const { service, make, repositories } = await setup();
    const { host } = await make("home");
    const original = repositories.hosts.update.bind(repositories.hosts);
    repositories.hosts.update = (id, changes) => {
      repositories.hosts.create({
        domainId: host.domainId,
        hostname: "racer",
        ttl: 60,
        updateUsername: "racer",
        updateSecretHash: "$x",
      });
      return original(id, changes);
    };

    expect(() => service.update(SYSTEM, host.id, { updateUsername: "racer" })).toThrow(
      ValidationError,
    );
    repositories.hosts.update = () => {
      throw new Error("disk full");
    };
    expect(() => service.update(SYSTEM, host.id, { ttl: 61 })).toThrow("disk full");
  });
});

describe("HostService secrets and deletion", () => {
  it("regenerates the secret for owners and admins", async () => {
    const { service, make, owner, ownerActor, stranger, repositories } = await setup();
    const { host } = await make("home", { ownerUserId: owner.id });

    const secret = await service.regenerateSecret(ownerActor, host.id);

    const stored = repositories.hosts.findById(host.id);
    expect(await fastHasher.verify(stored?.updateSecretHash as string, secret)).toBe(true);
    expect(repositories.auditLog.list({ limit: 1 })[0]?.action).toBe("host.secret_regenerated");
    await expect(service.regenerateSecret(stranger, host.id)).rejects.toThrow(NotFoundError);
  });

  it("deletes a host with its CNAMEs and their records", async () => {
    const { service, make, domain, events, repositories, ownerActor } = await setup();
    const { host } = await make("home");
    service.createCname(SYSTEM, {
      domainId: domain.id,
      hostname: "www",
      targetHostId: host.id,
      ttl: 300,
    });

    expect(() => service.delete(ownerActor, host.id)).toThrow(ForbiddenError);
    service.delete(SYSTEM, host.id);

    expect(repositories.hosts.findById(host.id)).toBeNull();
    expect(repositories.cnames.list()).toEqual([]);
    expect(events().map((e) => [e.type, (e.data as { fqdn: string }).fqdn])).toEqual([
      ["host.created", host.fqdn],
      ["cname.created", "www.dyndns.example.com"],
      ["cname.deleted", "www.dyndns.example.com"],
      ["host.deleted", host.fqdn],
    ]);
  });
});

describe("HostService CNAMEs", () => {
  it("creates and deletes CNAMEs with events", async () => {
    const { service, make, domain, events, ownerActor } = await setup();
    const { host } = await make("home");

    const cname = service.createCname(SYSTEM, {
      domainId: domain.id,
      hostname: "WWW",
      targetHostId: host.id,
    });
    expect(cname).toMatchObject({ fqdn: "www.dyndns.example.com", ttl: 60 });
    expect(() => service.deleteCname(ownerActor, cname.id)).toThrow(ForbiddenError);
    service.deleteCname(SYSTEM, cname.id);

    expect(
      events()
        .slice(1)
        .map((e) => e.data),
    ).toEqual([
      { fqdn: "www.dyndns.example.com", target: host.fqdn, ttl: 60, actor: { type: "system" } },
      { fqdn: "www.dyndns.example.com", target: host.fqdn, actor: { type: "system" } },
    ]);
    expect(() => service.deleteCname(SYSTEM, cname.id)).toThrow(NotFoundError);
  });

  it("validates CNAMEs", async () => {
    const { service, make, domain, ownerActor } = await setup();
    const { host } = await make("home");

    expect(() =>
      service.createCname(SYSTEM, { domainId: domain.id, hostname: "www", targetHostId: 99 }),
    ).toThrow(fieldError("targetHostId"));
    expect(() =>
      service.createCname(SYSTEM, { domainId: domain.id, hostname: "home", targetHostId: host.id }),
    ).toThrow(fieldError("hostname"));
    expect(() =>
      service.createCname(SYSTEM, {
        domainId: domain.id,
        hostname: "www",
        targetHostId: host.id,
        ttl: 1,
      }),
    ).toThrow(fieldError("ttl"));
    expect(() =>
      service.createCname(ownerActor, {
        domainId: domain.id,
        hostname: "www",
        targetHostId: host.id,
      }),
    ).toThrow(ForbiddenError);
  });
});

describe("HostService addresses", () => {
  it("reports current addresses in the created event", async () => {
    const { service, domain, events, repositories } = await setup();
    const original = repositories.hosts.create.bind(repositories.hosts);
    repositories.hosts.create = (input) =>
      original({ ...input, ipv4: ip("9.9.9.9"), ipv6: ip("2606:4700:4700::1111") });

    await service.create(SYSTEM, { domainId: domain.id, hostname: "home" });

    expect(events()[0]?.data).toMatchObject({ ipv4: "9.9.9.9", ipv6: "2606:4700:4700::1111" });
  });
});

describe("HostService secret copies", () => {
  const APP_SECRET = "a".repeat(40);

  async function setupWithBox(box = createSecretBox(APP_SECRET)) {
    const test = createTestDatabase();
    let n = 0;
    const service = new HostService({
      repositories: test.repositories,
      passwordHasher: fastHasher,
      newSecret: () => `Secret-${++n}`,
      clock: test.clock,
      newId: () => `01JFQ7Z3K2M8X4N6P9R1S${String(++n).padStart(5, "0")}`,
      secretBox: box,
    });
    const domain = seedDomain(test.repositories);
    const owner = test.repositories.users.create({
      username: "owner",
      email: null,
      passwordHash: await fastHasher.hash("owner password"),
      role: "user",
      mustChangePassword: false,
    });
    const ownerActor: UserActor = {
      kind: "user",
      userId: owner.id,
      username: "owner",
      role: "user",
      ip: "9.9.9.9",
    };
    const { host, secret } = await service.create(SYSTEM, {
      domainId: domain.id,
      hostname: "home",
      ownerUserId: owner.id,
    });
    return { ...test, service, box, owner, ownerActor, host, secret };
  }

  it("stores an encrypted copy of a new and a regenerated secret", async () => {
    const { service, box, host, secret, ownerActor, repositories } = await setupWithBox();

    expect(host.updateSecretEnc).not.toBeNull();
    expect(host.updateSecretEnc).not.toContain(secret);
    expect(box.open(host.updateSecretEnc as string, UPDATE_SECRET_CONTEXT)).toBe(secret);
    expect(service.secretCopyStatus(host)).toBe("available");

    const renewed = await service.regenerateSecret(ownerActor, host.id);
    const stored = repositories.hosts.findById(host.id);
    expect(box.open(stored?.updateSecretEnc as string, UPDATE_SECRET_CONTEXT)).toBe(renewed);
  });

  it("stores no copy without an app secret", async () => {
    const { service, make, owner, ownerActor, repositories } = await setup();
    const { host } = await make("home", { ownerUserId: owner.id });
    await service.regenerateSecret(ownerActor, host.id);

    expect(host.updateSecretEnc).toBeNull();
    expect(repositories.hosts.findById(host.id)?.updateSecretEnc).toBeNull();
    expect(service.secretCopyStatus(host)).toBe("no-app-secret");
    await expect(service.revealSecret(ownerActor, host.id, "x")).rejects.toThrow(
      SECRET_COPY_MESSAGES["no-app-secret"],
    );
  });

  it("shows the secret to its owner after the password, and audits it", async () => {
    const { service, host, secret, ownerActor, repositories } = await setupWithBox();

    await expect(service.revealSecret(ownerActor, host.id, "owner password")).resolves.toBe(secret);
    expect(repositories.auditLog.list({ limit: 1 })[0]).toMatchObject({
      action: "host.secret_shown",
      entity: "host",
      entityId: String(host.id),
      username: "owner",
      ip: "9.9.9.9",
    });
  });

  it("rejects a wrong password without showing or auditing anything", async () => {
    const { service, host, ownerActor, repositories } = await setupWithBox();

    await expect(service.revealSecret(ownerActor, host.id, "wrong")).rejects.toMatchObject({
      name: "ValidationError",
      field: "password",
    });
    expect(repositories.auditLog.list({ limit: 1 })[0]?.action).toBe("host.created");
  });

  it("does not show secrets of hosts the user cannot see, nor to the system", async () => {
    const { service, host, ownerActor } = await setupWithBox();
    const stranger: UserActor = { ...ownerActor, userId: 999, username: "stranger" };

    await expect(service.revealSecret(stranger, host.id, "owner password")).rejects.toThrow(
      NotFoundError,
    );
    await expect(service.revealSecret(SYSTEM, host.id, "")).rejects.toThrow(ForbiddenError);
  });

  it("refuses an administrator actor whose account no longer exists", async () => {
    const { service, host, ownerActor } = await setupWithBox();
    const ghost: UserActor = { ...ownerActor, userId: 4242, role: "admin" };

    await expect(service.revealSecret(ghost, host.id, "owner password")).rejects.toThrow(
      ForbiddenError,
    );
  });

  it("explains a missing copy and a copy that cannot be decrypted", async () => {
    const { service, host, ownerActor, repositories } = await setupWithBox();
    repositories.hosts.update(host.id, { updateSecretEnc: null });
    const withoutCopy = repositories.hosts.findById(host.id) as typeof host;

    expect(service.secretCopyStatus(withoutCopy)).toBe("not-stored");
    await expect(service.revealSecret(ownerActor, host.id, "owner password")).rejects.toThrow(
      SECRET_COPY_MESSAGES["not-stored"],
    );

    repositories.hosts.update(host.id, {
      updateSecretEnc: createSecretBox("b".repeat(40)).seal("other", UPDATE_SECRET_CONTEXT),
    });
    await expect(service.revealSecret(ownerActor, host.id, "owner password")).rejects.toThrow(
      SECRET_COPY_MESSAGES.unreadable,
    );
  });
});
