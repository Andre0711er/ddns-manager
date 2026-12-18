/**
 * DNS provider for the Hetzner Cloud DNS API (`https://api.hetzner.cloud/v1`).
 * It works on record sets (RRSets): one name and type with all its values.
 * Changes run as asynchronous actions, which are awaited until they finish.
 */
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { ProviderError } from "../../application/errors.js";
import { type Clock, type DnsProvider, systemClock } from "../../application/ports.js";
import { relativeName } from "../../domain/hostname.js";
import { parseIp } from "../../domain/ip.js";
import { RECORD_TYPES, type RecordSet, type RecordType } from "../../domain/records.js";

export const HETZNER_API_URL = "https://api.hetzner.cloud/v1";
/** Label put on record sets this application creates, so they can be told apart in the console. */
export const MANAGED_BY_LABEL = { "managed-by": "ddns-manager" } as const;
/** TTL reported for record sets that use the zone's default TTL; never equal to a valid TTL. */
export const ZONE_DEFAULT_TTL = 0;

const PAGE_SIZE = 50;

export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

export interface HetznerCloudOptions {
  readonly token: string;
  readonly fetch?: typeof fetch;
  readonly baseUrl?: string;
  /** Per HTTP request (default 10 s). */
  readonly timeoutMs?: number;
  /** Pause between two polls of a running action (default 1 s). */
  readonly actionPollIntervalMs?: number;
  /** How long to wait for an action before giving up (default 60 s). */
  readonly actionTimeoutMs?: number;
  readonly clock?: Clock;
  readonly sleep?: Sleep;
}

const rrsetSchema = z.object({
  name: z.string(),
  type: z.string(),
  ttl: z.number().int().nullable(),
  records: z.array(z.object({ value: z.string() })),
});
type HetznerRrset = z.infer<typeof rrsetSchema>;

const listSchema = z.object({
  rrsets: z.array(rrsetSchema),
  meta: z.object({ pagination: z.object({ next_page: z.number().int().nullable() }) }),
});

const actionSchema = z.object({
  id: z.number().int(),
  command: z.string(),
  status: z.enum(["running", "success", "error"]),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
});
type HetznerAction = z.infer<typeof actionSchema>;

const actionResponseSchema = z.object({ action: actionSchema });
const rrsetResponseSchema = z.object({ rrset: rrsetSchema });
const errorResponseSchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});

interface RequestOptions {
  readonly body?: unknown;
  readonly signal?: AbortSignal | undefined;
  /** Return `null` for HTTP 404 instead of failing. */
  readonly allowNotFound?: boolean;
}

export class HetznerCloudProvider implements DnsProvider {
  readonly #token: string;
  readonly #fetch: typeof fetch;
  readonly #baseUrl: string;
  readonly #timeoutMs: number;
  readonly #pollIntervalMs: number;
  readonly #actionTimeoutMs: number;
  readonly #clock: Clock;
  readonly #sleep: Sleep;

  constructor(options: HetznerCloudOptions) {
    this.#token = options.token;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#baseUrl = options.baseUrl ?? HETZNER_API_URL;
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    this.#pollIntervalMs = options.actionPollIntervalMs ?? 1000;
    this.#actionTimeoutMs = options.actionTimeoutMs ?? 60_000;
    this.#clock = options.clock ?? systemClock;
    this.#sleep = options.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }));
  }

  async list(zone: string, signal?: AbortSignal): Promise<RecordSet[]> {
    const sets: RecordSet[] = [];
    let page: number | null = 1;
    while (page !== null) {
      const query = new URLSearchParams([
        ...RECORD_TYPES.map((type) => ["type", type]),
        ["per_page", String(PAGE_SIZE)],
        ["page", String(page)],
      ]);
      const body = parse(
        listSchema,
        await this.#request("GET", `${zonePath(zone)}/rrsets?${query}`, { signal }),
      );
      for (const rrset of body.rrsets) {
        const set = toRecordSet(zone, rrset);
        if (set !== null) sets.push(set);
      }
      const next = body.meta.pagination.next_page;
      if (next !== null && next <= page) {
        throw new ProviderError(`hetzner: invalid pagination (page ${page}, next ${next})`);
      }
      page = next;
    }
    return sets;
  }

  async upsert(zone: string, recordSet: RecordSet, signal?: AbortSignal): Promise<void> {
    const name = this.#relative(recordSet.name, zone);
    const path = rrsetPath(zone, name, recordSet.type);
    const records = recordSet.values.map((value) => ({
      value: toProviderValue(recordSet.type, value),
    }));

    const response = await this.#request("GET", path, { signal, allowNotFound: true });
    if (response === null) {
      const created = parse(
        actionResponseSchema,
        await this.#request("POST", `${zonePath(zone)}/rrsets`, {
          signal,
          body: {
            name,
            type: recordSet.type,
            ttl: recordSet.ttl,
            records,
            labels: MANAGED_BY_LABEL,
          },
        }),
      );
      await this.#waitFor(created.action, signal);
      return;
    }

    const current = toRecordSet(zone, parse(rrsetResponseSchema, response).rrset);
    if (current === null || !sameValues(current.values, recordSet.values)) {
      const changed = parse(
        actionResponseSchema,
        await this.#request("POST", `${path}/actions/set_records`, { signal, body: { records } }),
      );
      await this.#waitFor(changed.action, signal);
    }
    if (current === null || current.ttl !== recordSet.ttl) {
      const changed = parse(
        actionResponseSchema,
        await this.#request("POST", `${path}/actions/change_ttl`, {
          signal,
          body: { ttl: recordSet.ttl },
        }),
      );
      await this.#waitFor(changed.action, signal);
    }
  }

  async remove(zone: string, name: string, type: RecordType, signal?: AbortSignal): Promise<void> {
    const path = rrsetPath(zone, this.#relative(name, zone), type);
    const response = await this.#request("DELETE", path, { signal, allowNotFound: true });
    if (response !== null) {
      await this.#waitFor(parse(actionResponseSchema, response).action, signal);
    }
  }

  #relative(fqdn: string, zone: string): string {
    const name = relativeName(fqdn, zone);
    if (name === null) {
      throw new ProviderError(`hetzner: ${fqdn} is not in zone ${zone}`);
    }
    return name;
  }

  async #waitFor(action: HetznerAction, signal: AbortSignal | undefined): Promise<void> {
    const maxPolls = Math.ceil(this.#actionTimeoutMs / this.#pollIntervalMs);
    let current = action;
    for (let polls = 0; current.status === "running"; polls++) {
      if (polls >= maxPolls) {
        throw new ProviderError(
          `hetzner: action ${current.id} (${current.command}) still running after ${this.#actionTimeoutMs} ms`,
        );
      }
      await this.#sleep(this.#pollIntervalMs, signal);
      current = parse(
        actionResponseSchema,
        await this.#request("GET", `/zones/actions/${current.id}`, { signal }),
      ).action;
    }
    if (current.status === "error") {
      const reason = current.error === null ? "unknown error" : formatError(current.error);
      throw new ProviderError(
        `hetzner: action ${current.id} (${current.command}) failed: ${reason}`,
      );
    }
  }

  async #request(method: string, path: string, options: RequestOptions): Promise<unknown> {
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const signal =
      options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
    const what = `${method} ${path.split("?")[0]}`;
    try {
      const response = await this.#fetch(`${this.#baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.#token}`,
          accept: "application/json",
          ...(options.body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        signal,
      });
      const text = await response.text();
      if (response.status === 404 && options.allowNotFound === true) {
        return null;
      }
      if (!response.ok) {
        throw this.#httpError(what, response, text);
      }
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new ProviderError(`hetzner: ${what} returned invalid JSON`, {
          status: response.status,
        });
      }
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      if (options.signal?.aborted === true) throw options.signal.reason;
      if (timeout.aborted) {
        throw new ProviderError(`hetzner: ${what} timed out after ${this.#timeoutMs} ms`, {
          cause: error,
        });
      }
      throw new ProviderError(`hetzner: ${what} failed: ${(error as Error).message}`, {
        cause: error,
      });
    }
  }

  #httpError(what: string, response: Response, text: string): ProviderError {
    let detail = `HTTP ${response.status}`;
    try {
      const body = errorResponseSchema.safeParse(JSON.parse(text));
      if (body.success) detail += ` ${formatError(body.data.error)}`;
    } catch {
      // Not JSON (e.g. a proxy error page): the status code has to do.
    }
    const retryAfterMs =
      response.status === 429 || response.status === 503
        ? retryAfter(response.headers, this.#clock.now())
        : undefined;
    return new ProviderError(`hetzner: ${what} failed: ${detail}`, {
      status: response.status,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    });
  }
}

function zonePath(zone: string): string {
  return `/zones/${encodeURIComponent(zone)}`;
}

function rrsetPath(zone: string, name: string, type: RecordType): string {
  return `${zonePath(zone)}/rrsets/${encodeURIComponent(name)}/${type}`;
}

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new ProviderError(`hetzner: unexpected response (${z.prettifyError(result.error)})`);
  }
  return result.data;
}

function formatError(error: { readonly code: string; readonly message: string }): string {
  return `${error.code}: ${error.message}`;
}

/**
 * Wait time from `Retry-After` (seconds or HTTP date). Hetzner's
 * `RateLimit-Reset` is deliberately ignored: it says when the whole hourly
 * budget is refilled, while the next request is allowed after about a second,
 * so the normal retry schedule fits better.
 */
export function retryAfter(headers: Headers, now: number): number | undefined {
  const value = headers.get("retry-after");
  if (value === null) {
    return undefined;
  }
  if (/^\d+$/.test(value)) {
    return Number(value) * 1000;
  }
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

function isManagedType(type: string): type is RecordType {
  return (RECORD_TYPES as readonly string[]).includes(type);
}

function toRecordSet(zone: string, rrset: HetznerRrset): RecordSet | null {
  if (!isManagedType(rrset.type)) {
    return null;
  }
  const type = rrset.type;
  return {
    name: rrset.name === "@" ? zone : `${rrset.name}.${zone}`,
    type,
    ttl: rrset.ttl ?? ZONE_DEFAULT_TTL,
    values: rrset.records.map((record) => fromProviderValue(type, record.value)),
  };
}

/** CNAME targets are absolute names, which the zone file notation ends with a dot. */
function toProviderValue(type: RecordType, value: string): string {
  return type === "CNAME" ? `${value}.` : value;
}

function fromProviderValue(type: RecordType, value: string): string {
  if (type === "CNAME") {
    return value.toLowerCase().replace(/\.$/, "");
  }
  return parseIp(value)?.text ?? value;
}

function sameValues(a: readonly string[], b: readonly string[]): boolean {
  return [...a].sort().join("\n") === [...b].sort().join("\n");
}
