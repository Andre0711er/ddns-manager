import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeClock, START } from "../../../test/helpers/clock.js";
import { ProviderError } from "../../application/errors.js";
import {
  HETZNER_API_URL,
  type HetznerCloudOptions,
  HetznerCloudProvider,
  MANAGED_BY_LABEL,
  retryAfter,
  ZONE_DEFAULT_TTL,
} from "./hetzner-cloud.js";

interface Exchange {
  readonly method: string;
  readonly path: string;
  readonly status?: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
  readonly error?: Error;
}

interface Recorded {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
  readonly headers: Headers;
}

/** A scripted Hetzner API: every request must match the next expected exchange. */
function createApi() {
  const exchanges: Exchange[] = [];
  const requests: Recorded[] = [];
  const fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const path = `${url.pathname.slice(new URL(HETZNER_API_URL).pathname.length)}${url.search}`;
    requests.push({
      method,
      path,
      body: init.body === undefined ? undefined : JSON.parse(init.body as string),
      headers: new Headers(init.headers),
    });
    const next = exchanges.shift();
    if (next === undefined) throw new Error(`unexpected request ${method} ${path}`);
    expect(`${method} ${path}`).toBe(`${next.method} ${next.path}`);
    if (next.error !== undefined) throw next.error;
    const body = typeof next.body === "string" ? next.body : JSON.stringify(next.body ?? {});
    return new Response(body, { status: next.status ?? 200, headers: next.headers ?? {} });
  }) as typeof globalThis.fetch;

  const api = {
    fetch,
    requests,
    on(exchange: Exchange) {
      exchanges.push(exchange);
      return api;
    },
    expectDone() {
      expect(exchanges).toEqual([]);
    },
  };
  return api;
}

function provider(api: ReturnType<typeof createApi>, options: Partial<HetznerCloudOptions> = {}) {
  return new HetznerCloudProvider({
    token: "secret-token",
    fetch: api.fetch,
    sleep: async () => {},
    clock: createFakeClock(),
    ...options,
  });
}

const action = (
  status: "running" | "success" | "error" = "success",
  overrides: Record<string, unknown> = {},
) => ({
  action: { id: 7, command: "set_records", status, error: null, progress: 100, ...overrides },
});

const rrset = (name: string, type: string, ttl: number | null, values: string[]) => ({
  id: `${name}/${type}`,
  name,
  type,
  ttl,
  labels: {},
  protection: { change: false },
  records: values.map((value) => ({ value, comment: "" })),
});

const page = (rrsets: unknown[], next: number | null) => ({
  rrsets,
  meta: {
    pagination: {
      page: 1,
      per_page: 50,
      previous_page: null,
      next_page: next,
      last_page: 2,
      total_entries: 3,
    },
  },
});

const LIST = "/zones/example.com/rrsets?type=A&type=AAAA&type=CNAME&per_page=50";
const HOME = "/zones/example.com/rrsets/home.dyndns/A";
const home = { name: "home.dyndns.example.com", type: "A", ttl: 60, values: ["9.9.9.9"] } as const;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("HetznerCloudProvider.list", () => {
  it("reads every page and translates names, values and TTLs", async () => {
    const api = createApi()
      .on({
        method: "GET",
        path: `${LIST}&page=1`,
        body: page(
          [
            rrset("@", "A", 3600, ["203.0.113.1"]),
            rrset("home.dyndns", "AAAA", 60, ["2001:DB8:0:0::1"]),
          ],
          2,
        ),
      })
      .on({
        method: "GET",
        path: `${LIST}&page=2`,
        body: page(
          [
            rrset("www", "CNAME", null, ["Home.Dyndns.Example.com."]),
            rrset("@", "MX", 3600, ["10 mail.example.com."]),
          ],
          null,
        ),
      });

    const sets = await provider(api).list("example.com");

    expect(sets).toEqual([
      { name: "example.com", type: "A", ttl: 3600, values: ["203.0.113.1"] },
      { name: "home.dyndns.example.com", type: "AAAA", ttl: 60, values: ["2001:db8::1"] },
      {
        name: "www.example.com",
        type: "CNAME",
        ttl: ZONE_DEFAULT_TTL,
        values: ["home.dyndns.example.com"],
      },
    ]);
    api.expectDone();
    expect(api.requests[0]?.headers.get("authorization")).toBe("Bearer secret-token");
    expect(api.requests[0]?.headers.get("accept")).toBe("application/json");
    expect(api.requests[0]?.headers.has("content-type")).toBe(false);
  });

  it("keeps a value it cannot parse as an address as it is", async () => {
    const api = createApi().on({
      method: "GET",
      path: `${LIST}&page=1`,
      body: page([rrset("odd", "A", 60, ["not-an-ip"])], null),
    });

    expect(await provider(api).list("example.com")).toEqual([
      { name: "odd.example.com", type: "A", ttl: 60, values: ["not-an-ip"] },
    ]);
  });

  it("refuses pagination that does not move forward", async () => {
    const api = createApi().on({ method: "GET", path: `${LIST}&page=1`, body: page([], 1) });

    await expect(provider(api).list("example.com")).rejects.toThrow(
      "hetzner: invalid pagination (page 1, next 1)",
    );
  });
});

describe("HetznerCloudProvider.upsert", () => {
  it("creates a missing record set with the managed-by label", async () => {
    const api = createApi()
      .on({ method: "GET", path: HOME, status: 404, body: { error: { code: "not_found" } } })
      .on({ method: "POST", path: "/zones/example.com/rrsets", status: 201, body: action() });

    await provider(api).upsert("example.com", home);

    api.expectDone();
    expect(api.requests[1]?.body).toEqual({
      name: "home.dyndns",
      type: "A",
      ttl: 60,
      records: [{ value: "9.9.9.9" }],
      labels: MANAGED_BY_LABEL,
    });
    expect(api.requests[1]?.headers.get("content-type")).toBe("application/json");
  });

  it("writes CNAME targets as absolute names and the apex as @", async () => {
    const api = createApi()
      .on({ method: "GET", path: "/zones/example.com/rrsets/%40/CNAME", status: 404 })
      .on({ method: "POST", path: "/zones/example.com/rrsets", status: 201, body: action() });

    await provider(api).upsert("example.com", {
      name: "example.com",
      type: "CNAME",
      ttl: 300,
      values: ["home.dyndns.example.com"],
    });

    expect(api.requests[1]?.body).toMatchObject({
      name: "@",
      records: [{ value: "home.dyndns.example.com." }],
    });
  });

  it("encodes wildcard names in the path", async () => {
    const api = createApi().on({
      method: "GET",
      path: "/zones/example.com/rrsets/*.home.dyndns/A",
      body: { rrset: rrset("*.home.dyndns", "A", 60, ["9.9.9.9"]) },
    });

    await provider(api).upsert("example.com", { ...home, name: "*.home.dyndns.example.com" });

    api.expectDone();
  });

  it("only replaces the values when the TTL is unchanged", async () => {
    const api = createApi()
      .on({
        method: "GET",
        path: HOME,
        body: { rrset: rrset("home.dyndns", "A", 60, ["1.1.1.1"]) },
      })
      .on({ method: "POST", path: `${HOME}/actions/set_records`, status: 201, body: action() });

    await provider(api).upsert("example.com", home);

    api.expectDone();
    expect(api.requests[1]?.body).toEqual({ records: [{ value: "9.9.9.9" }] });
  });

  it("only changes the TTL when the values are unchanged", async () => {
    const api = createApi()
      .on({
        method: "GET",
        path: HOME,
        body: { rrset: rrset("home.dyndns", "A", null, ["9.9.9.9"]) },
      })
      .on({ method: "POST", path: `${HOME}/actions/change_ttl`, status: 201, body: action() });

    await provider(api).upsert("example.com", home);

    api.expectDone();
    expect(api.requests[1]?.body).toEqual({ ttl: 60 });
  });

  it("changes values and TTL when both differ", async () => {
    const api = createApi()
      .on({
        method: "GET",
        path: HOME,
        body: { rrset: rrset("home.dyndns", "A", 300, ["1.1.1.1"]) },
      })
      .on({ method: "POST", path: `${HOME}/actions/set_records`, status: 201, body: action() })
      .on({ method: "POST", path: `${HOME}/actions/change_ttl`, status: 201, body: action() });

    await provider(api).upsert("example.com", home);

    api.expectDone();
  });

  it("changes nothing when the record set is already as desired", async () => {
    const api = createApi().on({
      method: "GET",
      path: HOME,
      body: { rrset: rrset("home.dyndns", "A", 60, ["9.9.9.9"]) },
    });

    await provider(api).upsert("example.com", home);

    api.expectDone();
  });

  it("replaces a record set of an unexpected type", async () => {
    const api = createApi()
      .on({ method: "GET", path: HOME, body: { rrset: rrset("home.dyndns", "TXT", 60, ["x"]) } })
      .on({ method: "POST", path: `${HOME}/actions/set_records`, status: 201, body: action() })
      .on({ method: "POST", path: `${HOME}/actions/change_ttl`, status: 201, body: action() });

    await provider(api).upsert("example.com", home);

    api.expectDone();
  });

  it("refuses names outside the zone", async () => {
    const api = createApi();

    await expect(
      provider(api).upsert("example.com", { ...home, name: "home.example.org" }),
    ).rejects.toThrow(new ProviderError("hetzner: home.example.org is not in zone example.com"));
    expect(api.requests).toEqual([]);
  });
});

describe("HetznerCloudProvider actions", () => {
  it("polls a running action until it succeeds", async () => {
    const sleep = vi.fn(async () => {});
    const api = createApi()
      .on({ method: "GET", path: HOME, status: 404 })
      .on({
        method: "POST",
        path: "/zones/example.com/rrsets",
        status: 201,
        body: action("running"),
      })
      .on({ method: "GET", path: "/zones/actions/7", body: action("running") })
      .on({ method: "GET", path: "/zones/actions/7", body: action("success") });

    await provider(api, { sleep, actionPollIntervalMs: 500 }).upsert("example.com", home);

    api.expectDone();
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(500, undefined);
  });

  it("waits with real timers by default", async () => {
    const api = createApi()
      .on({ method: "DELETE", path: HOME, status: 201, body: action("running") })
      .on({ method: "GET", path: "/zones/actions/7", body: action("success") });

    await new HetznerCloudProvider({
      token: "t",
      fetch: api.fetch,
      actionPollIntervalMs: 1,
    }).remove("example.com", home.name, "A");

    api.expectDone();
  });

  it("reports a failed action", async () => {
    const api = createApi()
      .on({ method: "GET", path: HOME, status: 404 })
      .on({
        method: "POST",
        path: "/zones/example.com/rrsets",
        status: 201,
        body: action("error", {
          command: "create_rrset",
          error: { code: "action_failed", message: "Action failed" },
        }),
      });

    await expect(provider(api).upsert("example.com", home)).rejects.toThrow(
      "hetzner: action 7 (create_rrset) failed: action_failed: Action failed",
    );
  });

  it("reports a failed action without details", async () => {
    const api = createApi().on({
      method: "DELETE",
      path: HOME,
      status: 201,
      body: action("error", { command: "delete_rrset" }),
    });

    await expect(provider(api).remove("example.com", home.name, "A")).rejects.toThrow(
      "hetzner: action 7 (delete_rrset) failed: unknown error",
    );
  });

  it("gives up on an action that keeps running", async () => {
    const api = createApi()
      .on({ method: "DELETE", path: HOME, status: 201, body: action("running") })
      .on({ method: "GET", path: "/zones/actions/7", body: action("running") })
      .on({ method: "GET", path: "/zones/actions/7", body: action("running") });

    await expect(
      provider(api, { actionPollIntervalMs: 1000, actionTimeoutMs: 2000 }).remove(
        "example.com",
        home.name,
        "A",
      ),
    ).rejects.toThrow("hetzner: action 7 (set_records) still running after 2000 ms");
    api.expectDone();
  });
});

describe("HetznerCloudProvider.remove", () => {
  it("deletes the record set and waits for the action", async () => {
    const api = createApi().on({ method: "DELETE", path: HOME, status: 201, body: action() });

    await provider(api).remove("example.com", home.name, "A");

    api.expectDone();
  });

  it("succeeds when the record set does not exist", async () => {
    const api = createApi().on({ method: "DELETE", path: HOME, status: 404 });

    await provider(api).remove("example.com", home.name, "A");

    api.expectDone();
  });
});

describe("HetznerCloudProvider errors", () => {
  const failing = (exchange: Omit<Exchange, "method" | "path">) =>
    provider(createApi().on({ method: "DELETE", path: HOME, ...exchange })).remove(
      "example.com",
      home.name,
      "A",
    );

  it("includes the API error code and message, never the token", async () => {
    const error = await failing({
      status: 401,
      body: { error: { code: "unauthorized", message: "unable to authenticate" } },
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({
      message: `hetzner: DELETE ${HOME} failed: HTTP 401 unauthorized: unable to authenticate`,
      status: 401,
      retryAfterMs: undefined,
    });
    expect(String((error as Error).message)).not.toContain("secret-token");
  });

  it("falls back to the status code for bodies that are not API errors", async () => {
    await expect(failing({ status: 502, body: "<html>Bad Gateway</html>" })).rejects.toThrow(
      `hetzner: DELETE ${HOME} failed: HTTP 502`,
    );
    await expect(failing({ status: 500, body: { message: "other shape" } })).rejects.toMatchObject({
      message: `hetzner: DELETE ${HOME} failed: HTTP 500`,
      status: 500,
    });
  });

  it("passes on how long to wait after HTTP 429", async () => {
    await expect(
      failing({
        status: 429,
        body: { error: { code: "rate_limit_exceeded", message: "limit reached" } },
        headers: { "Retry-After": "Fri, 18 Dec 2026 09:02:00 GMT" },
      }),
    ).rejects.toMatchObject({ status: 429, retryAfterMs: 120_000 });
  });

  it("leaves the wait to the retry schedule when only RateLimit-Reset is sent", async () => {
    await expect(
      failing({
        status: 429,
        body: { error: { code: "rate_limit_exceeded", message: "limit reached" } },
        headers: { "RateLimit-Reset": String(START / 1000 + 3300), "RateLimit-Remaining": "0" },
      }),
    ).rejects.toMatchObject({ status: 429, retryAfterMs: undefined });
  });

  it("passes on Retry-After of HTTP 503", async () => {
    await expect(failing({ status: 503, headers: { "Retry-After": "30" } })).rejects.toMatchObject({
      retryAfterMs: 30_000,
    });
  });

  it("rejects successful responses that are not JSON or have the wrong shape", async () => {
    await expect(failing({ status: 201, body: "not json" })).rejects.toThrow(
      `hetzner: DELETE ${HOME} returned invalid JSON`,
    );
    await expect(failing({ status: 201, body: { action: { id: "x" } } })).rejects.toThrow(
      /^hetzner: unexpected response \(/,
    );
  });

  it("reports network errors", async () => {
    await expect(failing({ error: new TypeError("fetch failed") })).rejects.toThrow(
      `hetzner: DELETE ${HOME} failed: fetch failed`,
    );
  });

  it("times out slow requests", async () => {
    const slow = (async (_input: unknown, init: RequestInit = {}) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      })) as typeof fetch;

    await expect(
      new HetznerCloudProvider({ token: "t", fetch: slow, timeoutMs: 5 }).remove(
        "example.com",
        home.name,
        "A",
      ),
    ).rejects.toThrow(`hetzner: DELETE ${HOME} timed out after 5 ms`);
  });

  it("passes the caller's abort on unchanged", async () => {
    const controller = new AbortController();
    const reason = new Error("shutting down");
    const hanging = (async (_input: unknown, init: RequestInit = {}) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        controller.abort(reason);
      })) as typeof fetch;

    await expect(
      new HetznerCloudProvider({ token: "t", fetch: hanging }).list(
        "example.com",
        controller.signal,
      ),
    ).rejects.toBe(reason);
  });

  it("uses the global fetch by default", async () => {
    const api = createApi().on({ method: "DELETE", path: HOME, status: 404 });
    vi.stubGlobal("fetch", api.fetch);

    await new HetznerCloudProvider({ token: "t" }).remove("example.com", home.name, "A");

    api.expectDone();
  });
});

describe("retryAfter", () => {
  const now = Date.parse("2026-12-18T09:00:00.000Z");
  const headers = (init: Record<string, string>) => new Headers(init);

  it("reads Retry-After in seconds or as an HTTP date", () => {
    expect(retryAfter(headers({ "retry-after": "15" }), now)).toBe(15_000);
    expect(retryAfter(headers({ "retry-after": "Fri, 18 Dec 2026 09:01:00 GMT" }), now)).toBe(
      60_000,
    );
    expect(retryAfter(headers({ "retry-after": "Fri, 18 Dec 2026 08:00:00 GMT" }), now)).toBe(0);
  });

  it("returns undefined without a usable Retry-After", () => {
    expect(retryAfter(headers({}), now)).toBeUndefined();
    expect(retryAfter(headers({ "retry-after": "soon" }), now)).toBeUndefined();
    expect(retryAfter(headers({ "ratelimit-reset": String(now / 1000 + 5) }), now)).toBeUndefined();
  });
});
