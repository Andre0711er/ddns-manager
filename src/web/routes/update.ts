import { getConnInfo } from "@hono/node-server/conninfo";
import { type Context, Hono } from "hono";
import type { Credentials, UpdateService } from "../../application/update-service.js";
import { formatUpdateResponse, type ResponseStyle } from "../../domain/dyndns.js";
import type { Cidr } from "../../domain/ip.js";
import { resolveClientIp } from "../client-ip.js";

/** Paths of the DynDNS2 update endpoint, identical to the Go original. */
export const UPDATE_PATHS = ["/update", "/nic/update", "/v2/update", "/v3/update"] as const;

export const AUTH_REALM = "ddns-manager";

export interface UpdateRouteOptions {
  readonly service: UpdateService;
  readonly style: ResponseStyle;
  readonly trustedProxies: readonly Cidr[];
  /** Also accept `username`/`password` query parameters (for clients without Basic Auth). */
  readonly allowQueryCredentials: boolean;
  /** Address of the TCP peer; defaults to the Node.js socket. */
  readonly getPeerAddress?: (c: Context) => string | undefined;
}

/** Decodes `Authorization: Basic …`; the password may contain colons. */
export function parseBasicAuth(header: string | undefined): Credentials | null {
  const match = header === undefined ? null : /^Basic\s+([A-Za-z0-9+/]+=*)\s*$/i.exec(header);
  if (match === null) {
    return null;
  }
  const decoded = Buffer.from(match[1] as string, "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  if (colon <= 0) {
    return null;
  }
  return { username: decoded.slice(0, colon), password: decoded.slice(colon + 1) };
}

function queryCredentials(query: URLSearchParams): Credentials | null {
  const username = query.get("username");
  const password = query.get("password");
  return username && password ? { username, password } : null;
}

const socketPeer = (c: Context): string | undefined => {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    return undefined;
  }
};

export function createUpdateRoutes(options: UpdateRouteOptions): Hono {
  const app = new Hono();
  const getPeer = options.getPeerAddress ?? socketPeer;

  const handler = async (c: Context) => {
    const query = new URL(c.req.url).searchParams;
    const credentials =
      parseBasicAuth(c.req.header("authorization")) ??
      (options.allowQueryCredentials ? queryCredentials(query) : null);
    const callerIp = resolveClientIp({
      peer: getPeer(c),
      forwardedFor: c.req.header("x-forwarded-for"),
      trustedProxies: options.trustedProxies,
    });

    const result = await options.service.handle({
      credentials,
      query,
      callerIp,
      userAgent: c.req.header("user-agent") ?? null,
    });

    const response = formatUpdateResponse(result.outcome, options.style);
    c.header("Content-Type", "text/plain; charset=utf-8");
    c.header("Cache-Control", "no-store");
    if (response.status === 401) {
      c.header("WWW-Authenticate", `Basic realm="${AUTH_REALM}", charset="UTF-8"`);
    }
    if (result.retryAfterMs !== undefined) {
      c.header("Retry-After", String(Math.ceil(result.retryAfterMs / 1000)));
    }
    return c.body(response.body, response.status as 200);
  };

  for (const path of UPDATE_PATHS) {
    app.get(path, handler);
  }

  // Health check of the Go original, kept for existing monitoring.
  app.get("/ping", (c) => c.json({ message: "OK" }));

  return app;
}
