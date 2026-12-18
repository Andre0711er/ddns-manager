import type { NewDomain, NewHost } from "../../src/application/ports.js";
import type { Host, ManagedDomain } from "../../src/domain/entities.js";
import { type IpAddress, parseIp } from "../../src/domain/ip.js";
import { Database, IN_MEMORY } from "../../src/infrastructure/db/database.js";
import { MIGRATIONS } from "../../src/infrastructure/db/migrations/index.js";
import { migrate } from "../../src/infrastructure/db/migrator.js";
import {
  createRepositories,
  type Repositories,
} from "../../src/infrastructure/db/repositories/index.js";
import { createFakeClock } from "./clock.js";

/** A fresh, fully migrated in-memory database with repositories and a fake clock. */
export function createTestDatabase() {
  const clock = createFakeClock();
  const db = Database.open(IN_MEMORY);
  migrate(db, MIGRATIONS, () => clock.now());
  const repositories = createRepositories(db, clock);
  return { db, clock, repositories };
}

export function ip(text: string): IpAddress {
  const parsed = parseIp(text);
  if (parsed === null) throw new Error(`test setup: ${text} is not an IP address`);
  return parsed;
}

let sequence = 0;

export function seedDomain(
  repositories: Repositories,
  overrides: Partial<NewDomain> = {},
): ManagedDomain {
  return repositories.domains.create({
    fqdn: "dyndns.example.com",
    provider: "hetzner",
    zone: "example.com",
    defaultTtl: 60,
    allowWildcard: false,
    ...overrides,
  });
}

export function seedHost(repositories: Repositories, overrides: Partial<NewHost> = {}): Host {
  sequence++;
  const domainId =
    overrides.domainId ?? (repositories.domains.list()[0] ?? seedDomain(repositories)).id;
  return repositories.hosts.create({
    domainId,
    hostname: `host${sequence}`,
    ttl: 60,
    updateUsername: `user${sequence}`,
    updateSecretHash: "$argon2id$test",
    ...overrides,
  });
}
