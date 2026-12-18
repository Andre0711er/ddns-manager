import { domainToASCII } from "node:url";
import { decodePunycode } from "./punycode.js";
import { err, ok, type Result } from "./result.js";

/** RFC 1035: at most 253 characters in text form (without the trailing dot). */
export const MAX_FQDN_LENGTH = 253;
export const MAX_LABEL_LENGTH = 63;

export type HostnameError =
  | "empty"
  | "too_long"
  | "not_fully_qualified"
  | "empty_label"
  | "label_too_long"
  | "invalid_characters"
  | "hyphen_at_edge"
  | "numeric_tld"
  | "invalid_idn";

const HOSTNAME_ERROR_MESSAGES: Readonly<Record<HostnameError, string>> = {
  empty: "the name is empty",
  too_long: "the name is longer than 253 characters",
  not_fully_qualified: "the name needs at least two labels, e.g. example.com",
  empty_label: "the name contains an empty label (two dots in a row?)",
  label_too_long: "a label is longer than 63 characters",
  invalid_characters: "only letters, digits and hyphens are allowed",
  hyphen_at_edge: "a label must not start or end with a hyphen",
  numeric_tld: "the last label must not be numeric",
  invalid_idn: "the internationalized name is not valid",
};

/** A sentence for users about why a name was rejected. */
export function describeHostnameError(error: HostnameError): string {
  return HOSTNAME_ERROR_MESSAGES[error];
}

const LABEL_CHARS = /^[a-z0-9-]+$/;
const NUMERIC = /^\d+$/;

/**
 * Validates a single DNS label (RFC 1123 host name rules) and returns it in
 * lowercase ASCII. Internationalized labels are converted to punycode.
 */
export function normalizeLabel(input: string): Result<string, HostnameError> {
  if (input === "") {
    return err("empty");
  }
  if (input.includes(".")) {
    return err("invalid_characters");
  }
  const ascii = toAscii(input);
  return ascii.ok ? checkLabel(ascii.value) : ascii;
}

/**
 * Validates a fully qualified domain name and returns it in lowercase ASCII
 * without a trailing dot. At least two labels are required and the top-level
 * label must not be all-numeric (so that IP addresses are never mistaken for names).
 */
export function normalizeFqdn(input: string): Result<string, HostnameError> {
  const name = input.endsWith(".") ? input.slice(0, -1) : input;
  if (name === "") {
    return err("empty");
  }
  const ascii = toAscii(name);
  if (!ascii.ok) {
    return ascii;
  }
  if (ascii.value.length > MAX_FQDN_LENGTH) {
    return err("too_long");
  }

  const labels = ascii.value.split(".");
  if (labels.length < 2) {
    return err("not_fully_qualified");
  }
  for (const label of labels) {
    const checked = checkLabel(label);
    if (!checked.ok) {
      return checked;
    }
  }
  if (NUMERIC.test(labels.at(-1) as string)) {
    return err("numeric_tld");
  }
  return ok(ascii.value);
}

/** True if `fqdn` equals `zone` or lies below it (both normalized). */
export function isWithinZone(fqdn: string, zone: string): boolean {
  return fqdn === zone || fqdn.endsWith(`.${zone}`);
}

/**
 * Name of `fqdn` relative to `zone`, as DNS provider APIs expect it:
 * `home.dyndns.example.com` in zone `example.com` becomes `home.dyndns`,
 * the zone apex becomes `@`. Returns `null` if the name is outside the zone.
 */
export function relativeName(fqdn: string, zone: string): string | null {
  if (fqdn === zone) {
    return "@";
  }
  return isWithinZone(fqdn, zone) ? fqdn.slice(0, -(zone.length + 1)) : null;
}

/**
 * Splits `fqdn` into a single host label and the longest matching managed
 * domain, e.g. `home.dyndns.example.com` → `home` + `dyndns.example.com`.
 * Returns `null` if no domain matches or more than one label would remain.
 */
export function splitHostname(
  fqdn: string,
  domains: readonly string[],
): { readonly host: string; readonly domain: string } | null {
  let best: string | null = null;
  for (const domain of domains) {
    if (fqdn.endsWith(`.${domain}`) && (best === null || domain.length > best.length)) {
      best = domain;
    }
  }
  if (best === null) {
    return null;
  }
  const host = fqdn.slice(0, -(best.length + 1));
  return host.includes(".") ? null : { host, domain: best };
}

function toAscii(input: string): Result<string, HostnameError> {
  const lower = input.toLowerCase();
  if (/^[\x20-\x7e]*$/.test(lower)) {
    return ok(lower);
  }
  // domainToASCII applies UTS #46 mapping; it returns "" for names it cannot convert.
  const ascii = domainToASCII(lower);
  return ascii === "" ? err("invalid_idn") : ok(ascii);
}

function checkLabel(label: string): Result<string, HostnameError> {
  if (label === "") {
    return err("empty_label");
  }
  if (label.length > MAX_LABEL_LENGTH) {
    return err("label_too_long");
  }
  if (!LABEL_CHARS.test(label)) {
    return err("invalid_characters");
  }
  if (label.startsWith("-") || label.endsWith("-")) {
    return err("hyphen_at_edge");
  }
  if (label.startsWith("xn--") && !isValidPunycodeLabel(label)) {
    return err("invalid_idn");
  }
  return ok(label);
}

/**
 * An `xn--` label is valid if its payload decodes, yields non-ASCII text, and
 * that text encodes back to exactly this label (rules out non-canonical forms).
 */
function isValidPunycodeLabel(label: string): boolean {
  const decoded = decodePunycode(label.slice(4));
  return (
    decoded !== null &&
    [...decoded].some((char) => (char.codePointAt(0) as number) > 0x7f) &&
    domainToASCII(decoded) === label
  );
}
