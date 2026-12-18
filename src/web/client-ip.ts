import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context } from "hono";
import { type Cidr, cidrContains, type IpAddress, parseIp } from "../domain/ip.js";

/** Address of the TCP peer from the Node.js socket; `undefined` outside a Node.js server. */
export function socketPeer(c: Context): string | undefined {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    return undefined;
  }
}

export interface ClientIpInput {
  /** Address of the TCP peer, e.g. the reverse proxy. */
  readonly peer: string | undefined;
  /** Raw `X-Forwarded-For` header(s), comma-separated. */
  readonly forwardedFor: string | undefined;
  readonly trustedProxies: readonly Cidr[];
}

const isTrusted = (ip: IpAddress, trusted: readonly Cidr[]) =>
  trusted.some((cidr) => cidrContains(cidr, ip));

/**
 * Determines the client's address. `X-Forwarded-For` is only honored if the
 * peer is a trusted proxy; the chain is then walked from the right and the
 * first address that is not a trusted proxy is the client. An unparsable entry
 * ends the walk at the last trusted hop, so a forged header cannot inject an
 * address. Returns null if not even the peer is a valid IP address.
 */
export function resolveClientIp({
  peer,
  forwardedFor,
  trustedProxies,
}: ClientIpInput): IpAddress | null {
  let current = peer === undefined ? null : parseIp(peer);
  if (current === null || forwardedFor === undefined) {
    return current;
  }
  const hops = forwardedFor
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  while (isTrusted(current, trustedProxies)) {
    const next = hops.pop();
    const parsed = next === undefined ? null : parseIp(next);
    if (parsed === null) {
      return current;
    }
    current = parsed;
  }
  return current;
}
