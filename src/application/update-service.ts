/**
 * Handles DynDNS update requests: authentication, rate limits, validation,
 * and the atomic write of new addresses, update log entry and outbox event.
 */
import {
  effectiveAddresses,
  type HostResult,
  parseUpdateRequest,
  type QueryParams,
  type ResponseStyle,
  type UpdateOutcome,
} from "../domain/dyndns.js";
import type { Host, UpdateLogResult } from "../domain/entities.js";
import { createEvent } from "../domain/events.js";
import { type IpAddress, ipEquals, isPublicIp, parseCidr } from "../domain/ip.js";
import type { IdGenerator } from "../domain/ulid.js";
import { MissingReferenceError } from "./errors.js";
import type {
  Clock,
  HostRepository,
  OutboxRepository,
  PasswordHasher,
  TransactionRunner,
  UpdateLogRepository,
} from "./ports.js";
import { FixedWindowRateLimiter, type RateLimit } from "./rate-limiter.js";
import { GATE_RETRY_AFTER_MS, VerificationGate } from "./verification-gate.js";

export interface Credentials {
  readonly username: string;
  readonly password: string;
}

export interface UpdateCommand {
  /** `null` if the client sent no credentials (yet). */
  readonly credentials: Credentials | null;
  readonly query: QueryParams;
  /** The client's address as determined from the connection and trusted proxies. */
  readonly callerIp: IpAddress | null;
  readonly userAgent: string | null;
}

export interface UpdateResult {
  readonly outcome: UpdateOutcome;
  /** Set for `abuse`: when the client may try again. */
  readonly retryAfterMs?: number;
}

export interface UpdateLimits {
  /** Failed logins per caller address (IPv6: per /64). */
  readonly authFailures: RateLimit;
  /** Failed logins per update username, from addresses that never logged in successfully. */
  readonly accountFailures: RateLimit;
  /** Update requests per host. */
  readonly hostRequests: RateLimit;
}

export const DEFAULT_UPDATE_LIMITS: UpdateLimits = {
  authFailures: { limit: 10, windowMs: 15 * 60_000 },
  accountFailures: { limit: 30, windowMs: 15 * 60_000 },
  hostRequests: { limit: 30, windowMs: 60_000 },
};

/** Password checks one caller address may run at once (several hosts behind one NAT). */
export const UPDATE_CHECKS_PER_CALLER = 4;

/** Addresses remembered per account as "has logged in successfully". */
const MAX_KNOWN_ADDRESSES_PER_ACCOUNT = 16;

/**
 * Rate-limit key for a caller: IPv4 by address, IPv6 by its /64, because a
 * single IPv6 connection usually controls a whole /64 and could rotate within it.
 */
export function callerKey(ip: IpAddress | null): string {
  if (ip === null) {
    return "unknown";
  }
  return ip.family === 4 ? ip.text : (parseCidr(`${ip.text}/64`) as { text: string }).text;
}

export interface UpdateServiceDependencies {
  readonly repositories: TransactionRunner & {
    readonly hosts: HostRepository;
    readonly updateLog: UpdateLogRepository;
    readonly outbox: OutboxRepository;
  };
  readonly passwordHasher: PasswordHasher;
  readonly clock: Clock;
  readonly newId: IdGenerator;
  readonly style: ResponseStyle;
  readonly limits?: Partial<UpdateLimits>;
  /** Shared with the web login in production, so both together stay within the limit. */
  readonly verificationGate?: VerificationGate;
}

const MAX_USER_AGENT_LENGTH = 200;

interface LogContext {
  readonly hostId: number | null;
  readonly callerIp: IpAddress | null;
  readonly userAgent: string | null;
  readonly ipv4?: IpAddress | null;
  readonly ipv6?: IpAddress | null;
}

export class UpdateService {
  readonly #deps: UpdateServiceDependencies;
  readonly #authFailures: FixedWindowRateLimiter;
  readonly #accountFailures: FixedWindowRateLimiter;
  readonly #hostRequests: FixedWindowRateLimiter;
  /** Per update username: caller keys that logged in successfully (most recent last). */
  readonly #knownCallers = new Map<string, string[]>();

  readonly #gate: VerificationGate;

  constructor(deps: UpdateServiceDependencies) {
    this.#deps = deps;
    this.#gate = deps.verificationGate ?? new VerificationGate();
    const limits = { ...DEFAULT_UPDATE_LIMITS, ...deps.limits };
    this.#authFailures = new FixedWindowRateLimiter(limits.authFailures, deps.clock);
    this.#accountFailures = new FixedWindowRateLimiter(limits.accountFailures, deps.clock);
    this.#hostRequests = new FixedWindowRateLimiter(limits.hostRequests, deps.clock);
  }

  async handle(command: UpdateCommand): Promise<UpdateResult> {
    const userAgent = command.userAgent?.slice(0, MAX_USER_AGENT_LENGTH) ?? null;
    const base = { hostId: null, callerIp: command.callerIp, userAgent };
    const ipKey = callerKey(command.callerIp);

    const blocked = this.#authFailures.check(ipKey);
    if (!blocked.allowed) {
      // Logged once per window, so a blocked client cannot flood the log.
      if (this.#authFailures.claimReport(ipKey)) {
        this.#log(
          base,
          "abuse",
          "too many failed logins from this address, further requests are refused",
        );
      }
      return { outcome: { kind: "error", code: "abuse" }, retryAfterMs: blocked.retryAfterMs };
    }

    // Clients that only send credentials after a 401 challenge come here first: not a failure.
    if (command.credentials === null) {
      return { outcome: { kind: "error", code: "badauth" } };
    }

    // Distributed guessing against one account: refuse callers that never logged in successfully.
    // The same applies to unknown usernames, so the answer does not reveal whether a user exists.
    const { username } = command.credentials;
    const accountBlocked = this.#accountFailures.check(username);
    if (!accountBlocked.allowed && !this.#isKnownCaller(username, ipKey)) {
      if (this.#accountFailures.claimReport(username)) {
        this.#log(
          base,
          "abuse",
          "too many failed logins for this username, unknown addresses are refused",
        );
      }
      return {
        outcome: { kind: "error", code: "abuse" },
        retryAfterMs: accountBlocked.retryAfterMs,
      };
    }

    // Refused callers are not counted as failures: no password was checked. The
    // answer is 911 ("try again later"), not abuse: DynDNS2 clients stop for good
    // after abuse, and several hosts behind one NAT may well update at the same time.
    const checked = await this.#gate.run(
      ipKey,
      () => this.#authenticate(command.credentials as Credentials),
      UPDATE_CHECKS_PER_CALLER,
    );
    if (!checked.ok) {
      return { outcome: { kind: "error", code: "911" }, retryAfterMs: GATE_RETRY_AFTER_MS };
    }
    const host = checked.value;
    if (host === null || typeof host === "number") {
      this.#authFailures.hit(ipKey);
      this.#accountFailures.hit(username);
      this.#log({ ...base, hostId: host }, "badauth", "wrong username or password");
      return { outcome: { kind: "error", code: "badauth" } };
    }
    this.#rememberCaller(username, ipKey);
    const context = { ...base, hostId: host.id };

    const hostKey = String(host.id);
    const rate = this.#hostRequests.hit(hostKey);
    if (!rate.allowed) {
      if (this.#hostRequests.claimReport(hostKey)) {
        this.#log(
          context,
          "abuse",
          "too many update requests for this host, further requests are refused",
        );
      }
      return { outcome: { kind: "error", code: "abuse" }, retryAfterMs: rate.retryAfterMs };
    }

    const request = parseUpdateRequest(command.query, this.#deps.style);
    if (!request.ok) {
      this.#log(context, request.error.code, request.error.detail);
      return { outcome: { kind: "error", code: request.error.code } };
    }

    if (!host.enabled) {
      this.#log(context, "nohost", "host is disabled");
      return {
        outcome: {
          kind: "hosts",
          results: request.value.hostnames.map(() => ({ code: "nohost" })),
        },
      };
    }

    if (command.callerIp === null && request.value.ipv4 === null && request.value.ipv6 === null) {
      this.#log(
        context,
        "badrequest",
        "no address in the request and the caller address is unknown",
      );
      return { outcome: { kind: "error", code: "badrequest" } };
    }
    const sent = effectiveAddresses(request.value, command.callerIp as IpAddress);
    const applied = {
      ipv4: host.ipv4Enabled ? sent.ipv4 : null,
      ipv6: host.ipv6Enabled ? sent.ipv6 : null,
    };
    const disallowed = [applied.ipv4, applied.ipv6].find(
      (ip): ip is IpAddress => ip !== null && !host.allowPrivateIps && !isPublicIp(ip),
    );
    if (disallowed !== undefined) {
      this.#log(
        { ...context, ...applied },
        "badrequest",
        `${disallowed.text} is not a public address`,
      );
      return { outcome: { kind: "error", code: "badrequest" } };
    }

    const results = request.value.hostnames.map((fqdn): HostResult => {
      if (fqdn !== host.fqdn) {
        this.#log(context, "nohost", `${fqdn} does not belong to these credentials`);
        return { code: "nohost" };
      }
      return this.#apply(host.id, applied, { ...context, ...applied });
    });
    return { outcome: { kind: "hosts", results } };
  }

  /** The host for valid credentials; the host id if only the password was wrong; null for an unknown user. */
  async #authenticate({ username, password }: Credentials): Promise<Host | number | null> {
    const host = this.#deps.repositories.hosts.findByUpdateUsername(username);
    if (host === null) {
      await this.#deps.passwordHasher.verifyDummy(password);
      return null;
    }
    return (await this.#deps.passwordHasher.verify(host.updateSecretHash, password))
      ? host
      : host.id;
  }

  #isKnownCaller(username: string, ipKey: string): boolean {
    return this.#knownCallers.get(username)?.includes(ipKey) ?? false;
  }

  #rememberCaller(username: string, ipKey: string): void {
    const known = (this.#knownCallers.get(username) ?? []).filter((key) => key !== ipKey);
    known.push(ipKey);
    this.#knownCallers.set(username, known.slice(-MAX_KNOWN_ADDRESSES_PER_ACCOUNT));
  }

  /**
   * Compares with the host as stored right now (inside the transaction), not
   * with the copy read before the asynchronous password check, so concurrent
   * requests neither report a stale `good` nor emit duplicate events.
   */
  #apply(
    hostId: number,
    applied: { readonly ipv4: IpAddress | null; readonly ipv6: IpAddress | null },
    context: LogContext,
  ): HostResult {
    const { repositories, clock, newId } = this.#deps;
    return repositories.transaction((): HostResult => {
      const host = repositories.hosts.findById(hostId);
      if (host === null) {
        this.#log({ ...context, hostId: null }, "nohost", "host was deleted during the request");
        return { code: "nohost" };
      }
      const changed = {
        ipv4: applied.ipv4 !== null && (host.ipv4 === null || !ipEquals(host.ipv4, applied.ipv4)),
        ipv6: applied.ipv6 !== null && (host.ipv6 === null || !ipEquals(host.ipv6, applied.ipv6)),
      };
      const reported = [applied.ipv4 ?? host.ipv4, applied.ipv6 ?? host.ipv6].filter(
        (ip): ip is IpAddress => ip !== null,
      );

      if (!changed.ipv4 && !changed.ipv6) {
        this.#log(context, "nochg", "addresses unchanged");
        return { code: "nochg", addresses: reported };
      }

      repositories.hosts.setAddresses(host.id, {
        ...(changed.ipv4 ? { ipv4: applied.ipv4 } : {}),
        ...(changed.ipv6 ? { ipv6: applied.ipv6 } : {}),
      });
      const change = (old: IpAddress | null, next: IpAddress | null, isChanged: boolean) => ({
        old: old?.text ?? null,
        new: (isChanged ? next : old)?.text ?? null,
      });
      repositories.outbox.append(
        createEvent(
          "host.ip_changed",
          {
            fqdn: host.fqdn,
            ttl: host.ttl,
            ipv4: change(host.ipv4, applied.ipv4, changed.ipv4),
            ipv6: change(host.ipv6, applied.ipv6, changed.ipv6),
            source: "update-api",
            callerIp: context.callerIp?.text ?? null,
            userAgent: context.userAgent,
          },
          { now: () => clock.now(), newId },
        ),
      );
      const what = [
        changed.ipv4 ? `A ${(applied.ipv4 as IpAddress).text}` : null,
        changed.ipv6 ? `AAAA ${(applied.ipv6 as IpAddress).text}` : null,
      ]
        .filter((part) => part !== null)
        .join(", ");
      this.#log(context, "good", `updated ${what}`);
      return { code: "good", addresses: reported };
    });
  }

  #log(context: LogContext, result: UpdateLogResult, message: string): void {
    const entry = {
      hostId: context.hostId,
      result,
      message,
      sentIpv4: context.ipv4?.text ?? null,
      sentIpv6: context.ipv6?.text ?? null,
      callerIp: context.callerIp?.text ?? null,
      userAgent: context.userAgent,
    };
    try {
      this.#deps.repositories.updateLog.append(entry);
    } catch (error) {
      // The host was deleted while the request was in flight: keep the entry without it.
      if (!(error instanceof MissingReferenceError)) throw error;
      this.#deps.repositories.updateLog.append({
        ...entry,
        hostId: null,
        message: `${message} (host deleted)`,
      });
    }
  }
}
