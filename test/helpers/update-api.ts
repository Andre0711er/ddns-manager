import type { PasswordHasher } from "../../src/application/ports.js";
import { type UpdateLimits, UpdateService } from "../../src/application/update-service.js";
import type { VerificationGate } from "../../src/application/verification-gate.js";
import type { ResponseStyle } from "../../src/domain/dyndns.js";
import { type Cidr, parseCidr } from "../../src/domain/ip.js";
import { createApp } from "../../src/web/app.js";
import { createUpdateRoutes } from "../../src/web/routes/update.js";
import { createTestDatabase, seedDomain } from "./database.js";
import { fastHasher } from "./hasher.js";
import { createTestLogger } from "./logger.js";

export const USERNAME = "home-user";
export const PASSWORD = "s3cr:et";
export const FQDN = "home.dyndns.example.com";

export interface UpdateApiOptions {
  readonly style?: ResponseStyle;
  readonly trustedProxies?: readonly string[];
  readonly allowQueryCredentials?: boolean;
  readonly limits?: Partial<UpdateLimits>;
  readonly passwordHasher?: PasswordHasher;
  readonly verificationGate?: VerificationGate;
}

/** The real update routes on an in-memory database with one host `home.dyndns.example.com`. */
export async function createUpdateApi(options: UpdateApiOptions = {}) {
  const test = createTestDatabase();
  const domain = seedDomain(test.repositories);
  const host = test.repositories.hosts.create({
    domainId: domain.id,
    hostname: "home",
    ttl: 60,
    updateUsername: USERNAME,
    updateSecretHash: await fastHasher.hash(PASSWORD),
  });
  let id = 0;
  const style = options.style ?? "dyndns2";
  const service = new UpdateService({
    repositories: test.repositories,
    passwordHasher: options.passwordHasher ?? fastHasher,
    clock: test.clock,
    newId: () => `01KCPPKE26${String(++id).padStart(16, "0")}`,
    style,
    ...(options.limits === undefined ? {} : { limits: options.limits }),
    ...(options.verificationGate === undefined
      ? {}
      : { verificationGate: options.verificationGate }),
  });
  const trustedProxies = (options.trustedProxies ?? []).map((text) => parseCidr(text) as Cidr);
  const { logger } = createTestLogger();
  const app = createApp({
    logger,
    routes: [
      createUpdateRoutes({
        service,
        style,
        trustedProxies,
        allowQueryCredentials: options.allowQueryCredentials ?? false,
      }),
    ],
  });

  /** Sends a request as if it came from `peer` over TCP. */
  const request = (path: string, init: RequestInit & { peer?: string } = {}) => {
    const { peer = "9.9.9.9", ...rest } = init;
    return app.request(path, rest, { incoming: { socket: { remoteAddress: peer } } });
  };
  const basic = (username = USERNAME, password = PASSWORD) =>
    `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;

  /** The newest update log entries, newest first. */
  const log = (limit = 100) => test.repositories.updateLog.listRecent({ limit });

  return { ...test, host, app, request, basic, log };
}
