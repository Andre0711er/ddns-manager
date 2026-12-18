import { describe, expect, it } from "vitest";
import { createTestDatabase, seedHost } from "../../test/helpers/database.js";
import { SYSTEM, type UserActor } from "./actor.js";
import { DomainService } from "./domain-service.js";
import { ForbiddenError, NotFoundError, ValidationError } from "./errors.js";

function setup() {
  const test = createTestDatabase();
  let n = 0;
  const service = new DomainService({
    repositories: test.repositories,
    clock: test.clock,
    newId: () => `01JFQ7Z3K2M8X4N6P9R1S${String(++n).padStart(5, "0")}`,
  });
  const input = {
    fqdn: " DynDNS.Example.com ",
    zone: "example.com",
    provider: "hetzner",
    defaultTtl: 60,
    allowWildcard: false,
  };
  return { ...test, service, input };
}

const user: UserActor = { kind: "user", userId: 1, username: "u", role: "user", ip: null };

describe("DomainService", () => {
  it("creates, lists, updates and deletes domains with audit entries", () => {
    const { service, input, repositories, clock } = setup();

    const domain = service.create(SYSTEM, input);
    expect(domain).toMatchObject({
      fqdn: "dyndns.example.com",
      zone: "example.com",
      provider: "hetzner",
    });
    expect(service.list(SYSTEM)).toEqual([domain]);
    expect(service.get(SYSTEM, domain.id)).toEqual(domain);

    clock.advance(1000);
    const updated = service.update(SYSTEM, domain.id, {
      provider: "dry-run",
      defaultTtl: 300,
      allowWildcard: true,
    });
    expect(updated).toMatchObject({ provider: "dry-run", defaultTtl: 300, allowWildcard: true });
    service.update(SYSTEM, domain.id, {});

    service.delete(SYSTEM, domain.id);
    expect(service.list(SYSTEM)).toEqual([]);
    expect(repositories.auditLog.list({ limit: 10 }).map((e) => [e.action, e.diff])).toEqual([
      ["domain.deleted", { fqdn: "dyndns.example.com" }],
      [
        "domain.updated",
        {
          provider: { old: "hetzner", new: "dry-run" },
          defaultTtl: { old: 60, new: 300 },
          allowWildcard: { old: false, new: true },
        },
      ],
      [
        "domain.created",
        {
          fqdn: "dyndns.example.com",
          zone: "example.com",
          provider: "hetzner",
          defaultTtl: 60,
          allowWildcard: false,
        },
      ],
    ]);
  });

  it.each([
    [{ fqdn: "bad_name.example.com" }, "fqdn", "only letters, digits and hyphens are allowed"],
    [{ zone: "com" }, "zone", "the name needs at least two labels, e.g. example.com"],
    [{ zone: "example.org" }, "zone", "dyndns.example.com is not part of the zone example.org"],
    [{ provider: "route53" }, "provider", 'unknown provider "route53"'],
    [
      { defaultTtl: 30 },
      "defaultTtl",
      "the TTL must be a whole number of seconds from 60 to 86400",
    ],
  ])("rejects %j", (change, field, message) => {
    const { service, input } = setup();

    try {
      service.create(SYSTEM, { ...input, ...change });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationError);
      expect(error).toMatchObject({ field, message });
    }
  });

  it("rejects a domain that exists already", () => {
    const { service, input } = setup();
    service.create(SYSTEM, input);

    expect(() => service.create(SYSTEM, input)).toThrow(
      expect.objectContaining({
        field: "fqdn",
        message: "the domain dyndns.example.com exists already",
      }),
    );
  });

  it("rejects invalid updates and unknown domains", () => {
    const { service, input } = setup();
    const domain = service.create(SYSTEM, input);

    expect(() => service.update(SYSTEM, domain.id, { provider: "x" })).toThrow(ValidationError);
    expect(() => service.update(SYSTEM, domain.id, { defaultTtl: 1 })).toThrow(ValidationError);
    expect(() => service.update(SYSTEM, 99, {})).toThrow(NotFoundError);
    expect(() => service.delete(SYSTEM, 99)).toThrow(NotFoundError);
  });

  it("refuses to delete a domain that still has hosts", () => {
    const { service, input, repositories } = setup();
    const domain = service.create(SYSTEM, input);
    seedHost(repositories, { domainId: domain.id });

    expect(() => service.delete(SYSTEM, domain.id)).toThrow(
      new ValidationError("the domain still has hosts or CNAMEs; delete them first"),
    );
  });

  it("passes other errors on", () => {
    const { service, input, repositories } = setup();
    repositories.domains.create = () => {
      throw new Error("disk full");
    };
    repositories.domains.delete = () => {
      throw new Error("disk full");
    };
    const existing = { ...input, fqdn: "x.example.com", id: 1 };

    expect(() => service.create(SYSTEM, input)).toThrow("disk full");
    repositories.domains.findById = () => ({
      ...existing,
      provider: "hetzner",
      createdAt: "",
      updatedAt: "",
    });
    expect(() => service.delete(SYSTEM, 1)).toThrow("disk full");
  });

  it("is for administrators only", () => {
    const { service, input } = setup();

    expect(() => service.list(user)).toThrow(ForbiddenError);
    expect(() => service.get(user, 1)).toThrow(ForbiddenError);
    expect(() => service.create(user, input)).toThrow(ForbiddenError);
    expect(() => service.update(user, 1, {})).toThrow(ForbiddenError);
    expect(() => service.delete(user, 1)).toThrow(ForbiddenError);
  });

  it("keeps the records at the old provider when the provider changes and syncs the domain", () => {
    const { service, input, repositories, db } = setup();
    const domain = service.create(SYSTEM, input);
    const other = service.create(SYSTEM, { ...input, fqdn: "other.example.com" });
    const host = seedHost(repositories, { domainId: domain.id, hostname: "home" });
    const elsewhere = seedHost(repositories, { domainId: other.id, hostname: "home" });
    repositories.cnames.create({
      domainId: domain.id,
      hostname: "www",
      targetHostId: host.id,
      ttl: 60,
    });
    const track = (recordName: string) =>
      repositories.syncState.setDesired(
        { provider: "hetzner", recordName, recordType: "A" },
        "example.com",
        "x",
      );
    for (const name of [host.fqdn, `*.${host.fqdn}`, "www.dyndns.example.com", elsewhere.fqdn])
      track(name);

    service.update(SYSTEM, domain.id, { provider: "dry-run" });

    expect(
      repositories.syncState.listByZone("hetzner", "example.com").map((s) => s.recordName),
    ).toEqual([elsewhere.fqdn]);
    const events = db.all("SELECT type, payload FROM outbox_events ORDER BY seq");
    expect(events.map((e) => e["type"])).toEqual(["domain.updated"]);
    expect(JSON.parse(events[0]?.["payload"] as string).data).toEqual({
      fqdn: "dyndns.example.com",
      changes: { provider: { old: "hetzner", new: "dry-run" } },
      actor: { type: "system" },
    });
  });

  it("syncs again without untracking when only wildcards change", () => {
    const { service, input, repositories, db } = setup();
    const domain = service.create(SYSTEM, input);
    const host = seedHost(repositories, { domainId: domain.id, hostname: "home" });
    repositories.syncState.setDesired(
      { provider: "hetzner", recordName: host.fqdn, recordType: "A" },
      "example.com",
      "x",
    );

    service.update(SYSTEM, domain.id, { allowWildcard: true });

    expect(repositories.syncState.listByZone("hetzner", "example.com")).toHaveLength(1);
    expect(db.all("SELECT type FROM outbox_events")).toEqual([{ type: "domain.updated" }]);
  });
});
