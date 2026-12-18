/**
 * DynDNS2 protocol: parsing update requests and formatting responses.
 * Compatible with the Go original (docker-ddns-server) via the `legacy` style.
 */
import { normalizeFqdn } from "./hostname.js";
import { type IpAddress, type IpFamily, parseIp } from "./ip.js";
import { err, ok, type Result } from "./result.js";

export const MAX_HOSTNAMES_PER_REQUEST = 20;

/** Errors that apply to the whole request. */
export type RequestErrorCode = "badauth" | "notfqdn" | "numhost" | "abuse" | "badrequest" | "911";

/** `dyndns2` follows the DynDNS2 spec; `legacy` keeps the Go original's behavior for clients (see `formatUpdateResponse`). */
export type ResponseStyle = "dyndns2" | "legacy";

export interface UpdateRequest {
  /** Normalized, de-duplicated FQDNs in request order. */
  readonly hostnames: readonly string[];
  readonly ipv4: IpAddress | null;
  readonly ipv6: IpAddress | null;
}

export interface RequestError {
  readonly code: "notfqdn" | "numhost" | "badrequest";
  /** Human-readable reason for the update log; never sent to the client. */
  readonly detail: string;
}

/** The subset of `URLSearchParams` the parser needs. */
export interface QueryParams {
  getAll(name: string): string[];
}

/** Parameters that may carry an address of either family, possibly comma-separated. */
const ANY_FAMILY_PARAMS = ["myip"] as const;
const FAMILY_PARAMS: Readonly<Record<IpFamily, readonly string[]>> = {
  4: ["myipv4", "ipv4"],
  6: ["myipv6", "ipv6", "ip6"],
};

/**
 * Parses the query of an update request. Empty address parameters are ignored,
 * because routers substitute an empty string when they have no address of a family.
 *
 * Invalid addresses depend on the style: `dyndns2` rejects them with `badrequest`;
 * `legacy` skips them like the Go original did, which then fell back to the
 * caller's address (e.g. for an unreplaced router placeholder such as `<ipaddr>`).
 * Conflicting valid addresses are rejected in both styles.
 */
export function parseUpdateRequest(
  query: QueryParams,
  style: ResponseStyle = "dyndns2",
): Result<UpdateRequest, RequestError> {
  const hostnames = parseHostnames(query);
  if (!hostnames.ok) {
    return hostnames;
  }
  const addresses = parseAddresses(query, style === "legacy");
  if (!addresses.ok) {
    return addresses;
  }
  return ok({ hostnames: hostnames.value, ...addresses.value });
}

/**
 * The addresses to set: those sent in the request, or the caller's own address
 * when the request names none (then only the caller's family is updated).
 */
export function effectiveAddresses(
  request: Pick<UpdateRequest, "ipv4" | "ipv6">,
  caller: IpAddress,
): { readonly ipv4: IpAddress | null; readonly ipv6: IpAddress | null } {
  if (request.ipv4 !== null || request.ipv6 !== null) {
    return { ipv4: request.ipv4, ipv6: request.ipv6 };
  }
  return caller.family === 4 ? { ipv4: caller, ipv6: null } : { ipv4: null, ipv6: caller };
}

function parseHostnames(query: QueryParams): Result<string[], RequestError> {
  const raw = splitValues(query.getAll("hostname"));
  if (raw.length === 0) {
    return err({ code: "notfqdn", detail: "hostname is missing" });
  }

  const hostnames: string[] = [];
  for (const value of raw) {
    const fqdn = normalizeFqdn(value);
    if (!fqdn.ok) {
      return err({ code: "notfqdn", detail: `"${value}" is not a valid FQDN (${fqdn.error})` });
    }
    if (!hostnames.includes(fqdn.value)) {
      hostnames.push(fqdn.value);
    }
  }
  if (hostnames.length > MAX_HOSTNAMES_PER_REQUEST) {
    return err({
      code: "numhost",
      detail: `${hostnames.length} hostnames in one request, at most ${MAX_HOSTNAMES_PER_REQUEST} allowed`,
    });
  }
  return ok(hostnames);
}

function parseAddresses(
  query: QueryParams,
  skipInvalid: boolean,
): Result<{ ipv4: IpAddress | null; ipv6: IpAddress | null }, RequestError> {
  const found: Record<IpFamily, IpAddress | null> = { 4: null, 6: null };

  const add = (param: string, value: string, family: IpFamily | null): RequestError | null => {
    const ip = parseIp(value);
    if (ip === null || (family !== null && ip.family !== family)) {
      if (skipInvalid) {
        return null;
      }
      const expected = family === null ? "IP" : `IPv${family}`;
      return {
        code: "badrequest",
        detail: `${param}: "${value}" is not a valid ${expected} address`,
      };
    }
    const existing = found[ip.family];
    if (existing !== null && existing.text !== ip.text) {
      return {
        code: "badrequest",
        detail: `conflicting IPv${ip.family} addresses ${existing.text} and ${ip.text}`,
      };
    }
    found[ip.family] = ip;
    return null;
  };

  const sources: [string, IpFamily | null][] = [
    ...ANY_FAMILY_PARAMS.map((param): [string, null] => [param, null]),
    ...FAMILY_PARAMS[4].map((param): [string, IpFamily] => [param, 4]),
    ...FAMILY_PARAMS[6].map((param): [string, IpFamily] => [param, 6]),
  ];
  for (const [param, family] of sources) {
    for (const value of splitValues(query.getAll(param))) {
      const problem = add(param, value, family);
      if (problem !== null) {
        return err(problem);
      }
    }
  }
  return ok({ ipv4: found[4], ipv6: found[6] });
}

/** Splits comma-separated values, trims them and drops empty entries. */
function splitValues(values: readonly string[]): string[] {
  return values
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter((value) => value !== "");
}

// --- responses --------------------------------------------------------------

export type HostResult =
  | { readonly code: "good" | "nochg"; readonly addresses: readonly IpAddress[] }
  | { readonly code: "nohost" };

export type UpdateOutcome =
  | { readonly kind: "error"; readonly code: RequestErrorCode }
  | { readonly kind: "hosts"; readonly results: readonly HostResult[] };

export interface UpdateResponse {
  readonly status: number;
  /** `text/plain` body, one line per result, each terminated by a newline. */
  readonly body: string;
}

const DYNDNS2_ERROR_STATUS: Readonly<Record<RequestErrorCode, number>> = {
  badauth: 401,
  notfqdn: 200,
  numhost: 200,
  abuse: 429,
  badrequest: 400,
  "911": 500,
};

const LEGACY_ERROR_STATUS: Readonly<Record<RequestErrorCode, number>> = {
  badauth: 401,
  notfqdn: 400,
  numhost: 400,
  abuse: 429,
  badrequest: 400,
  "911": 500,
};

export function formatUpdateResponse(outcome: UpdateOutcome, style: ResponseStyle): UpdateResponse {
  return style === "dyndns2" ? formatDyndns2(outcome) : formatLegacy(outcome);
}

function formatDyndns2(outcome: UpdateOutcome): UpdateResponse {
  if (outcome.kind === "error") {
    return { status: DYNDNS2_ERROR_STATUS[outcome.code], body: `${outcome.code}\n` };
  }
  const lines = outcome.results.map((result) =>
    result.code === "nohost"
      ? "nohost"
      : `${result.code} ${result.addresses.map((address) => address.text).join(",")}`,
  );
  return { status: 200, body: lines.map((line) => `${line}\n`).join("") };
}

/**
 * The Go original answers `good` for every successful update (it has no `nochg`)
 * and rejects unknown hosts during authentication, i.e. with `badauth`.
 */
function formatLegacy(outcome: UpdateOutcome): UpdateResponse {
  if (outcome.kind === "error") {
    return { status: LEGACY_ERROR_STATUS[outcome.code], body: `${outcome.code}\n` };
  }
  return outcome.results.some((result) => result.code === "nohost")
    ? { status: 401, body: "badauth\n" }
    : { status: 200, body: "good\n" };
}
