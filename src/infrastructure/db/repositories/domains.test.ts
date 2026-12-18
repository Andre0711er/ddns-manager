import { describe, expect, it } from "vitest";
import { createTestDatabase, seedDomain, seedHost } from "../../../../test/helpers/database.js";
import { DuplicateError, InUseError, NotFoundError } from "../../../application/errors.js";
import { ConstraintError } from "../database.js";

describe("SqliteDomainRepository", () => {
  it("creates and finds domains", () => {
    const { repositories } = createTestDatabase();

    const domain = seedDomain(repositories, { allowWildcard: true, defaultTtl: 300 });

    expect(domain).toEqual({
      id: 1,
      fqdn: "dyndns.example.com",
      provider: "hetzner",
      zone: "example.com",
      defaultTtl: 300,
      allowWildcard: true,
      createdAt: "2026-12-18T09:00:00.000Z",
      updatedAt: "2026-12-18T09:00:00.000Z",
    });
    expect(repositories.domains.findById(1)).toEqual(domain);
    expect(repositories.domains.findByFqdn("dyndns.example.com")).toEqual(domain);
    expect(repositories.domains.findById(2)).toBeNull();
    expect(repositories.domains.findByFqdn("other.example.com")).toBeNull();
  });

  it("lists domains by name", () => {
    const { repositories } = createTestDatabase();
    seedDomain(repositories, { fqdn: "b.example.com" });
    seedDomain(repositories, { fqdn: "a.example.com", provider: "dry-run" });

    expect(repositories.domains.list().map((d) => [d.fqdn, d.provider])).toEqual([
      ["a.example.com", "dry-run"],
      ["b.example.com", "hetzner"],
    ]);
  });

  it("rejects a duplicate FQDN", () => {
    const { repositories } = createTestDatabase();
    seedDomain(repositories);

    expect(() => seedDomain(repositories)).toThrow(
      new DuplicateError("domain dyndns.example.com already exists"),
    );
  });

  it.each([
    ["a zone that is not a parent", { fqdn: "dyndns.example.com", zone: "example.org" }],
    [
      "a zone that only ends with the same characters",
      { fqdn: "dyndns.myexample.com", zone: "example.com" },
    ],
    ["an unknown provider", { provider: "route53" as never }],
    ["a TTL below 60", { defaultTtl: 20 }],
  ])("rejects %s", (_, overrides) => {
    const { repositories } = createTestDatabase();

    expect(() => seedDomain(repositories, overrides)).toThrow(ConstraintError);
  });

  it("accepts the zone apex as domain", () => {
    const { repositories } = createTestDatabase();

    expect(seedDomain(repositories, { fqdn: "example.com", zone: "example.com" }).fqdn).toBe(
      "example.com",
    );
  });

  it("deletes unused domains and refuses domains in use", () => {
    const { repositories } = createTestDatabase();
    const unused = seedDomain(repositories, { fqdn: "unused.example.com" });
    const used = seedDomain(repositories);
    seedHost(repositories, { domainId: used.id });

    expect(repositories.domains.delete(unused.id)).toBe(true);
    expect(repositories.domains.delete(unused.id)).toBe(false);
    expect(() => repositories.domains.delete(used.id)).toThrow(
      new InUseError("the domain still has hosts or CNAMEs"),
    );
  });

  it("updates provider, default TTL and wildcards", () => {
    const { repositories, clock } = createTestDatabase();
    const domain = repositories.domains.create({
      fqdn: "dyndns.example.com",
      provider: "hetzner",
      zone: "example.com",
      defaultTtl: 60,
      allowWildcard: false,
    });
    clock.advance(1000);

    expect(repositories.domains.update(domain.id, { allowWildcard: true })).toEqual({
      ...domain,
      allowWildcard: true,
      updatedAt: "2026-12-18T09:00:01.000Z",
    });
    expect(
      repositories.domains.update(domain.id, { provider: "dry-run", defaultTtl: 300 }),
    ).toMatchObject({ provider: "dry-run", defaultTtl: 300, allowWildcard: true });
    expect(() => repositories.domains.update(99, {})).toThrow(NotFoundError);
  });
});
