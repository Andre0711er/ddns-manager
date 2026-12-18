/**
 * Sends webhook requests with node:http(s) and guards against SSRF: every
 * address a target resolves to is checked when the connection is made (so DNS
 * rebinding cannot slip a private address in after a check). Private, loopback
 * and other non-public addresses, as well as plain HTTP, are only allowed for
 * targets inside DDNS_WEBHOOK_ALLOWED_TARGETS. Redirects are not followed.
 */
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import { performance } from "node:perf_hooks";
import { WebhookSendError } from "../../application/errors.js";
import {
  type Clock,
  systemClock,
  type WebhookRequest,
  type WebhookResponse,
  type WebhookSender,
} from "../../application/ports.js";
import { type Cidr, cidrContains, type IpAddress, isPublicIp, parseIp } from "../../domain/ip.js";
import { parseRetryAfter } from "../http/retry-after.js";
import { signWebhook } from "./signature.js";

export const DEFAULT_TIMEOUT_MS = 10_000;
/** Bytes of the response body kept for the delivery log. */
export const EXCERPT_BYTES = 1024;

export type DnsLookup = (
  hostname: string,
  options: { readonly all: true; readonly family?: number },
  callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void;

export interface HttpWebhookSenderOptions {
  readonly allowedTargets: readonly Cidr[];
  readonly userAgent: string;
  readonly timeoutMs?: number;
  /** DNS resolution (tests). */
  readonly lookup?: DnsLookup;
  /** Extra trusted CA certificate (tests). */
  readonly ca?: string;
  readonly clock?: Clock;
  /** Monotonic time in ms for durations (tests). */
  readonly now?: () => number;
}

/** The target resolves to an address that may not be contacted. */
export class BlockedTargetError extends Error {}

export class HttpWebhookSender implements WebhookSender {
  readonly #options: HttpWebhookSenderOptions;
  readonly #lookup: DnsLookup;
  readonly #now: () => number;
  readonly #clock: Clock;

  constructor(options: HttpWebhookSenderOptions) {
    this.#options = options;
    this.#lookup = options.lookup ?? (dnsLookup as unknown as DnsLookup);
    this.#now = options.now ?? (() => performance.now());
    this.#clock = options.clock ?? systemClock;
  }

  checkUrl(raw: string): string | null {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return "not a valid URL";
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return "only http and https URLs are supported";
    }
    if (url.username !== "" || url.password !== "") {
      return "credentials in the URL are not allowed";
    }
    const literal = parseIp(url.hostname.replace(/^\[(.*)\]$/, "$1"));
    return literal === null ? null : this.#addressProblem(literal, url.protocol === "http:");
  }

  async send(request: WebhookRequest, signal?: AbortSignal): Promise<WebhookResponse> {
    const problem = this.checkUrl(request.url);
    if (problem !== null) {
      throw new WebhookSendError(`blocked: ${problem}`);
    }
    const url = new URL(request.url);
    const plainHttp = url.protocol === "http:";
    const timeoutMs = this.#options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
    const started = this.#now();

    try {
      const response = await this.#post(url, request, plainHttp, combined);
      return {
        status: response.status,
        durationMs: Math.round(this.#now() - started),
        excerpt: response.excerpt,
        ...(response.status === 429 || response.status === 503
          ? { retryAfterMs: parseRetryAfter(response.retryAfter, this.#clock.now()) }
          : {}),
      };
    } catch (error) {
      if (signal?.aborted === true) throw signal.reason;
      if (error instanceof BlockedTargetError) {
        throw new WebhookSendError(`blocked: ${error.message}`);
      }
      if (timeout.aborted) {
        throw new WebhookSendError(`timed out after ${timeoutMs} ms`, { cause: error });
      }
      const code = (error as NodeJS.ErrnoException).code;
      const message = (error as Error).message;
      throw new WebhookSendError(
        `request failed: ${message}${code === undefined || message.includes(code) ? "" : ` (${code})`}`,
        { cause: error },
      );
    }
  }

  #post(
    url: URL,
    request: WebhookRequest,
    plainHttp: boolean,
    signal: AbortSignal,
  ): Promise<{ status: number; excerpt: string; retryAfter: string | undefined }> {
    return new Promise((resolve, reject) => {
      const timestamp = Math.floor(this.#clock.now() / 1000);
      const options: https.RequestOptions = {
        method: "POST",
        headers: {
          "webhook-id": request.messageId,
          "webhook-timestamp": String(timestamp),
          "webhook-signature": signWebhook(request.secret, {
            id: request.messageId,
            timestamp,
            body: request.body,
          }),
          "content-type": "application/json",
          "content-length": Buffer.byteLength(request.body),
          "user-agent": this.#options.userAgent,
        },
        lookup: guardLookup(this.#lookup, (ip) => this.#addressProblem(ip, plainHttp)),
        signal,
        agent: false,
        ...(this.#options.ca === undefined ? {} : { ca: this.#options.ca }),
      };
      const req = (plainHttp ? http : https).request(url, options, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve({
            status: res.statusCode as number,
            excerpt: Buffer.concat(chunks).subarray(0, EXCERPT_BYTES).toString("utf8"),
            // Node.js keeps only the first of repeated Retry-After headers.
            retryAfter: res.headers["retry-after"],
          });
        };
        res.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
          size += chunk.length;
          if (size >= EXCERPT_BYTES) {
            finish();
            res.destroy();
          }
        });
        res.on("end", finish);
        res.on("close", finish);
        res.on("error", () => finish());
      });
      req.on("error", reject);
      req.end(request.body);
    });
  }

  /** Why `ip` may not be contacted, or `null`. */
  #addressProblem(ip: IpAddress, plainHttp: boolean): string | null {
    if (this.#options.allowedTargets.some((cidr) => cidrContains(cidr, ip))) {
      return null;
    }
    if (plainHttp) {
      return `plain HTTP is only allowed for targets in DDNS_WEBHOOK_ALLOWED_TARGETS (${ip.text} is not)`;
    }
    return isPublicIp(ip)
      ? null
      : `${ip.text} is not a public address and not in DDNS_WEBHOOK_ALLOWED_TARGETS`;
  }
}

/**
 * Wraps a DNS lookup so that a connection is only made when every address the
 * name resolves to passes `problemFor`; otherwise the lookup fails.
 */
export function guardLookup(
  lookup: DnsLookup,
  problemFor: (ip: IpAddress) => string | null,
): LookupFunction {
  const guarded = (
    hostname: string,
    options: { readonly all?: boolean; readonly family?: number },
    callback: (...args: unknown[]) => void,
  ) => {
    const family = options.family === 4 || options.family === 6 ? { family: options.family } : {};
    lookup(hostname, { all: true, ...family }, (error, addresses) => {
      if (error !== null) {
        callback(error);
        return;
      }
      for (const address of addresses) {
        const ip = parseIp(address.address);
        const problem = ip === null ? `unexpected address ${address.address}` : problemFor(ip);
        if (problem !== null) {
          callback(
            new BlockedTargetError(`${hostname} resolves to ${address.address}: ${problem}`),
          );
          return;
        }
      }
      const [first] = addresses;
      if (first === undefined) {
        callback(new BlockedTargetError(`${hostname} does not resolve to any address`));
      } else if (options.all === true) {
        callback(null, addresses);
      } else {
        callback(null, first.address, first.family);
      }
    });
  };
  return guarded as unknown as LookupFunction;
}
