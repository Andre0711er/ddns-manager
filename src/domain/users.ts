/** Rules for user accounts: names, roles and passwords. */
import { err, ok, type Result } from "./result.js";

export type Role = "admin" | "user";
export const ROLES: readonly Role[] = ["admin", "user"];

export const USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{2,63}$/;
/** NIST SP 800-63B: length matters more than composition rules. */
export const MIN_PASSWORD_LENGTH = 12;
/** Upper bound so that hashing stays cheap for hostile input. */
export const MAX_PASSWORD_LENGTH = 256;
const EMAIL_PATTERN = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]+$/;
const MAX_EMAIL_LENGTH = 254;

/** Lower-cases and checks a username: 3–64 of `a–z 0–9 . _ -`, starting with a letter or digit. */
export function normalizeUsername(input: string): Result<string, string> {
  const username = input.trim().toLowerCase();
  return USERNAME_PATTERN.test(username)
    ? ok(username)
    : err("the username must have 3 to 64 characters: a–z, 0–9, dot, underscore or hyphen");
}

/** `null` for an empty input (no email); otherwise a lower-cased, roughly checked address. */
export function normalizeEmail(input: string | null | undefined): Result<string | null, string> {
  const email = (input ?? "").trim().toLowerCase();
  if (email === "") {
    return ok(null);
  }
  return email.length <= MAX_EMAIL_LENGTH && EMAIL_PATTERN.test(email)
    ? ok(email)
    : err("the email address is not valid");
}

/** Checks a new password; returns why it is not acceptable, or `null`. */
export function passwordProblem(password: string, username: string): string | null {
  const length = [...password].length;
  if (length < MIN_PASSWORD_LENGTH) {
    return `the password must have at least ${MIN_PASSWORD_LENGTH} characters`;
  }
  if (length > MAX_PASSWORD_LENGTH) {
    return `the password must not have more than ${MAX_PASSWORD_LENGTH} characters`;
  }
  if (password.trim().toLowerCase() === username.toLowerCase()) {
    return "the password must not be the username";
  }
  if (new Set(password).size < 4) {
    return "the password is too simple";
  }
  return null;
}
