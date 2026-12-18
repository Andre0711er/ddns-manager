import { describe, expect, it } from "vitest";
import { createTestDatabase, ip, seedDomain, seedHost } from "../../../../test/helpers/database.js";
import {
  DuplicateError,
  MissingReferenceError,
  NotFoundError,
} from "../../../application/errors.js";
import { ConstraintError } from "../database.js";

describe("SqliteHostRepository.create", () => {
  it("creates a host with defaults and the full FQDN", () => {
    const { repositories } = createTestDatabase();
    const domain = seedDomain(repositories);

    const host = repositories.hosts.create({
      domainId: domain.id,
      hostname: "home",
      ttl: 60,
      updateUsername: "home-user",
      updateSecretHash: "$argon2id$hash",
    });

    expect(host).toEqual({
      id: 1,
      domainId: domain.id,
      hostname: "home",
      fqdn: "home.dyndns.example.com",
      ipv4: null,
      ipv4UpdatedAt: null,
      ipv6: null,
      ipv6UpdatedAt: null,
      ipv4Enabled: true,
      ipv6Enabled: true,
      allowPrivateIps: false,
      ttl: 60,
      updateUsername: "home-user",
      updateSecretHash: "$argon2id$hash",
      updateSecretEnc: null,
      ownerUserId: null,
      description: "",
      enabled: true,
      createdAt: "2026-12-18T09:00:00.000Z",
      updatedAt: "2026-12-18T09:00:00.000Z",
    });
  });

  it("stores all optional fields and the addresses with their timestamps", () => {
    const { repositories, db } = createTestDatabase();
    db.run(
      "INSERT INTO users (id, username, password_hash, role, created_at, updated_at) VALUES (7, 'admin', 'x', 'admin', 'now', 'now')",
    );

    const host = seedHost(repositories, {
      ipv4: ip("203.0.113.7"),
      ipv6: ip("2001:db8::1"),
      ipv4Enabled: false,
      ipv6Enabled: false,
      allowPrivateIps: true,
      ownerUserId: 7,
      description: "Office router",
      enabled: false,
    });

    expect(host).toMatchObject({
      ipv4: ip("203.0.113.7"),
      ipv4UpdatedAt: "2026-12-18T09:00:00.000Z",
      ipv6: ip("2001:db8::1"),
      ipv6UpdatedAt: "2026-12-18T09:00:00.000Z",
      ipv4Enabled: false,
      ipv6Enabled: false,
      allowPrivateIps: true,
      ownerUserId: 7,
      description: "Office router",
      enabled: false,
    });
  });

  it("rejects a taken name, a taken update username and a name used by a CNAME", () => {
    const { repositories } = createTestDatabase();
    const host = seedHost(repositories, { hostname: "home", updateUsername: "home-user" });
    repositories.cnames.create({
      domainId: host.domainId,
      hostname: "www",
      targetHostId: host.id,
      ttl: 60,
    });

    for (const overrides of [
      { hostname: "home" },
      { updateUsername: "home-user" },
      { hostname: "www" },
    ]) {
      expect(() => seedHost(repositories, overrides)).toThrow(
        new DuplicateError("the host name or update username is already taken"),
      );
    }
  });

  it("allows the same name in another domain", () => {
    const { repositories } = createTestDatabase();
    const main = seedDomain(repositories);
    const other = seedDomain(repositories, { fqdn: "other.example.com" });
    seedHost(repositories, { hostname: "home", domainId: main.id });

    expect(seedHost(repositories, { hostname: "home", domainId: other.id }).fqdn).toBe(
      "home.other.example.com",
    );
  });

  it("rejects an unknown domain or owner", () => {
    const { repositories } = createTestDatabase();
    seedDomain(repositories);

    expect(() => seedHost(repositories, { domainId: 99 })).toThrow(MissingReferenceError);
    expect(() => seedHost(repositories, { ownerUserId: 99 })).toThrow(
      new MissingReferenceError("the domain or owner does not exist"),
    );
  });

  it("rejects a TTL outside the allowed range", () => {
    const { repositories } = createTestDatabase();

    expect(() => seedHost(repositories, { ttl: 20 })).toThrow(ConstraintError);
  });
});

describe("SqliteHostRepository queries", () => {
  it("finds hosts by id, FQDN and update username", () => {
    const { repositories } = createTestDatabase();
    const host = seedHost(repositories, { hostname: "home", updateUsername: "home-user" });

    expect(repositories.hosts.findById(host.id)).toEqual(host);
    expect(repositories.hosts.findByFqdn("home.dyndns.example.com")).toEqual(host);
    expect(repositories.hosts.findByUpdateUsername("home-user")).toEqual(host);
    expect(repositories.hosts.findById(99)).toBeNull();
    expect(repositories.hosts.findByFqdn("home.example.com")).toBeNull();
    expect(repositories.hosts.findByUpdateUsername("nobody")).toBeNull();
  });

  it("lists hosts by domain and name", () => {
    const { repositories } = createTestDatabase();
    const b = seedDomain(repositories, { fqdn: "b.example.com" });
    const a = seedDomain(repositories, { fqdn: "a.example.com" });
    seedHost(repositories, { domainId: b.id, hostname: "x" });
    seedHost(repositories, { domainId: a.id, hostname: "z" });
    seedHost(repositories, { domainId: a.id, hostname: "y" });

    expect(repositories.hosts.list().map((h) => h.fqdn)).toEqual([
      "y.a.example.com",
      "z.a.example.com",
      "x.b.example.com",
    ]);
  });

  it("fails loudly on a corrupt stored address", () => {
    const { repositories, db } = createTestDatabase();
    const host = seedHost(repositories);
    db.run("UPDATE hosts SET ipv4 = 'garbage' WHERE id = :id", { id: host.id });

    expect(() => repositories.hosts.findById(host.id)).toThrow(
      'corrupt data: column ipv4 holds "garbage", which is not an IP address',
    );
  });
});

describe("SqliteHostRepository.update", () => {
  it("changes the given fields and the update timestamp", () => {
    const { repositories, clock } = createTestDatabase();
    const host = seedHost(repositories);
    clock.advance(60_000);

    const updated = repositories.hosts.update(host.id, {
      ttl: 300,
      updateUsername: "renamed",
      updateSecretHash: "new-hash",
      updateSecretEnc: "v1.sealed",
      ipv4Enabled: false,
      ipv6Enabled: false,
      allowPrivateIps: true,
      description: "changed",
      enabled: false,
      ownerUserId: null,
    });

    expect(updated).toEqual({
      ...host,
      ttl: 300,
      updateUsername: "renamed",
      updateSecretHash: "new-hash",
      updateSecretEnc: "v1.sealed",
      ipv4Enabled: false,
      ipv6Enabled: false,
      allowPrivateIps: true,
      description: "changed",
      enabled: false,
      updatedAt: "2026-12-18T09:01:00.000Z",
    });
  });

  it("ignores undefined fields and leaves the host untouched without changes", () => {
    const { repositories, clock } = createTestDatabase();
    const host = seedHost(repositories);
    clock.advance(60_000);

    expect(repositories.hosts.update(host.id, {})).toEqual(host);
    expect(repositories.hosts.update(host.id, { ttl: undefined } as never)).toEqual(host);
  });

  it("reports missing hosts and conflicts", () => {
    const { repositories } = createTestDatabase();
    const host = seedHost(repositories, { updateUsername: "a" });
    seedHost(repositories, { updateUsername: "b" });

    expect(() => repositories.hosts.update(99, { ttl: 300 })).toThrow(
      new NotFoundError("host 99 does not exist"),
    );
    expect(() => repositories.hosts.update(99, {})).toThrow(NotFoundError);
    expect(() => repositories.hosts.update(host.id, { updateUsername: "b" })).toThrow(
      DuplicateError,
    );
    expect(() => repositories.hosts.update(host.id, { ownerUserId: 42 })).toThrow(
      MissingReferenceError,
    );
  });
});

describe("SqliteHostRepository.setAddresses", () => {
  it("sets, keeps and clears each family independently with its own timestamp", () => {
    const { repositories, clock } = createTestDatabase();
    const host = seedHost(repositories, { ipv4: ip("198.51.100.1") });
    clock.advance(1000);

    const v6 = repositories.hosts.setAddresses(host.id, { ipv6: ip("2001:db8::1") });
    expect(v6).toMatchObject({
      ipv4: ip("198.51.100.1"),
      ipv4UpdatedAt: "2026-12-18T09:00:00.000Z",
      ipv6: ip("2001:db8::1"),
      ipv6UpdatedAt: "2026-12-18T09:00:01.000Z",
      updatedAt: "2026-12-18T09:00:01.000Z",
    });

    clock.advance(1000);
    const cleared = repositories.hosts.setAddresses(host.id, {
      ipv4: null,
      ipv6: ip("2001:db8::2"),
    });
    expect(cleared).toMatchObject({
      ipv4: null,
      ipv4UpdatedAt: "2026-12-18T09:00:02.000Z",
      ipv6: ip("2001:db8::2"),
      ipv6UpdatedAt: "2026-12-18T09:00:02.000Z",
    });
  });

  it("changes nothing for an empty change set", () => {
    const { repositories, clock } = createTestDatabase();
    const host = seedHost(repositories);
    clock.advance(1000);

    expect(repositories.hosts.setAddresses(host.id, {})).toEqual(host);
  });

  it("reports a missing host", () => {
    const { repositories } = createTestDatabase();

    expect(() => repositories.hosts.setAddresses(99, { ipv4: ip("203.0.113.7") })).toThrow(
      NotFoundError,
    );
  });
});

describe("SqliteHostRepository.delete", () => {
  it("deletes the host with its CNAMEs and update log", () => {
    const { repositories } = createTestDatabase();
    const host = seedHost(repositories);
    const other = seedHost(repositories);
    repositories.cnames.create({
      domainId: host.domainId,
      hostname: "www",
      targetHostId: host.id,
      ttl: 60,
    });
    const entry = {
      result: "good",
      message: "ok",
      sentIpv4: null,
      sentIpv6: null,
      callerIp: null,
      userAgent: null,
    } as const;
    repositories.updateLog.append({ ...entry, hostId: host.id });
    repositories.updateLog.append({ ...entry, hostId: other.id });

    expect(repositories.hosts.delete(host.id)).toBe(true);
    expect(repositories.hosts.delete(host.id)).toBe(false);
    expect(repositories.cnames.list()).toEqual([]);
    expect(repositories.updateLog.listRecent({ limit: 10 }).map((e) => e.hostId)).toEqual([
      other.id,
    ]);
  });
});
