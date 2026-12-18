import { describe, expect, it } from "vitest";
import {
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  normalizeEmail,
  normalizeUsername,
  passwordProblem,
} from "./users.js";

describe("normalizeUsername", () => {
  it.each([
    [" Admin ", "admin"],
    ["andre.marthaler", "andre.marthaler"],
    ["ops_team-2", "ops_team-2"],
    ["a1b", "a1b"],
  ])("accepts %j as %j", (input, expected) => {
    expect(normalizeUsername(input)).toEqual({ ok: true, value: expected });
  });

  it.each([["ab"], ["-admin"], [".admin"], ["admin user"], ["admïn"], ["a".repeat(65)], [""]])(
    "rejects %j",
    (input) => {
      expect(normalizeUsername(input)).toEqual({
        ok: false,
        error: "the username must have 3 to 64 characters: a–z, 0–9, dot, underscore or hyphen",
      });
    },
  );
});

describe("normalizeEmail", () => {
  it("treats a missing or empty address as none", () => {
    expect(normalizeEmail(undefined)).toEqual({ ok: true, value: null });
    expect(normalizeEmail(null)).toEqual({ ok: true, value: null });
    expect(normalizeEmail("  ")).toEqual({ ok: true, value: null });
  });

  it("lower-cases valid addresses", () => {
    expect(normalizeEmail(" Admin@Example.COM ")).toEqual({ ok: true, value: "admin@example.com" });
  });

  it.each([
    ["admin"],
    ["admin@localhost"],
    ["a b@example.com"],
    [`${"a".repeat(250)}@example.com`],
  ])("rejects %j", (input) => {
    expect(normalizeEmail(input)).toEqual({ ok: false, error: "the email address is not valid" });
  });
});

describe("passwordProblem", () => {
  it("accepts long passwords, also with spaces and emoji", () => {
    expect(passwordProblem("correct horse battery staple", "admin")).toBeNull();
    expect(passwordProblem("🔑🔒🗝️ secret phrase", "admin")).toBeNull();
  });

  it("counts characters, not bytes", () => {
    expect(passwordProblem("äöüßäöüßäöü", "admin")).toBe(
      `the password must have at least ${MIN_PASSWORD_LENGTH} characters`,
    );
  });

  it.each([
    ["short", `the password must have at least ${MIN_PASSWORD_LENGTH} characters`],
    [
      "x".repeat(MAX_PASSWORD_LENGTH + 1),
      `the password must not have more than ${MAX_PASSWORD_LENGTH} characters`,
    ],
    ["Administrator1", "the password must not be the username"],
    ["aaaaaaaaaaaaaaaa", "the password is too simple"],
    ["abababababababab", "the password is too simple"],
  ])("rejects %j", (password, problem) => {
    expect(passwordProblem(password, "administrator1")).toBe(problem);
  });
});
