import { describe, expect, it } from "vitest";
import { createTestDatabase, seedDomain, seedHost } from "../../../../test/helpers/database.js";
import { DuplicateError, MissingReferenceError } from "../../../application/errors.js";

describe("SqliteCnameRepository", () => {
  it("creates, finds, lists and deletes CNAMEs", () => {
    const { repositories } = createTestDatabase();
    const host = seedHost(repositories, { hostname: "home" });
    const other = seedHost(repositories, { hostname: "office" });

    const www = repositories.cnames.create({
      domainId: host.domainId,
      hostname: "www",
      targetHostId: host.id,
      ttl: 300,
    });
    const blog = repositories.cnames.create({
      domainId: host.domainId,
      hostname: "blog",
      targetHostId: host.id,
      ttl: 60,
    });
    const mail = repositories.cnames.create({
      domainId: host.domainId,
      hostname: "mail",
      targetHostId: other.id,
      ttl: 60,
    });

    expect(www).toEqual({
      id: 1,
      domainId: host.domainId,
      hostname: "www",
      fqdn: "www.dyndns.example.com",
      targetHostId: host.id,
      ttl: 300,
      createdAt: "2026-12-18T09:00:00.000Z",
      updatedAt: "2026-12-18T09:00:00.000Z",
    });
    expect(repositories.cnames.findById(www.id)).toEqual(www);
    expect(repositories.cnames.findById(99)).toBeNull();
    expect(repositories.cnames.findByFqdn("www.dyndns.example.com")).toEqual(www);
    expect(repositories.cnames.findByFqdn("home.dyndns.example.com")).toBeNull();
    expect(repositories.cnames.list().map((c) => c.hostname)).toEqual(["blog", "mail", "www"]);
    expect(repositories.cnames.listByTarget(host.id)).toEqual([blog, www]);

    expect(repositories.cnames.delete(mail.id)).toBe(true);
    expect(repositories.cnames.delete(mail.id)).toBe(false);
  });

  it("rejects names taken by a CNAME or a host", () => {
    const { repositories } = createTestDatabase();
    const host = seedHost(repositories, { hostname: "home" });
    repositories.cnames.create({
      domainId: host.domainId,
      hostname: "www",
      targetHostId: host.id,
      ttl: 60,
    });

    for (const hostname of ["www", "home"]) {
      expect(() =>
        repositories.cnames.create({
          domainId: host.domainId,
          hostname,
          targetHostId: host.id,
          ttl: 60,
        }),
      ).toThrow(new DuplicateError("the name is already taken"));
    }
  });

  it("rejects an unknown domain or target", () => {
    const { repositories } = createTestDatabase();
    const host = seedHost(repositories);

    expect(() =>
      repositories.cnames.create({
        domainId: host.domainId,
        hostname: "x",
        targetHostId: 99,
        ttl: 60,
      }),
    ).toThrow(new MissingReferenceError("the domain or target host does not exist"));
  });

  it("keeps renamed rows from colliding (triggers on update)", () => {
    const { repositories, db } = createTestDatabase();
    const domain = seedDomain(repositories);
    const host = seedHost(repositories, { domainId: domain.id, hostname: "home" });
    const cname = repositories.cnames.create({
      domainId: domain.id,
      hostname: "www",
      targetHostId: host.id,
      ttl: 60,
    });

    expect(() =>
      db.run("UPDATE hosts SET hostname = 'www' WHERE id = :id", { id: host.id }),
    ).toThrow("name already used by a CNAME");
    expect(() =>
      db.run("UPDATE cnames SET hostname = 'home' WHERE id = :id", { id: cname.id }),
    ).toThrow("name already used by a host");
  });
});
