import { describe, expect, it } from "vitest";
import { DuplicateError, InUseError, MissingReferenceError } from "../../../application/errors.js";
import { ConstraintError } from "../database.js";
import { translateConstraints } from "./rows.js";

const failWith = (error: unknown) => () => {
  throw error;
};

describe("translateConstraints", () => {
  it("returns the result when nothing fails", () => {
    expect(translateConstraints({ duplicate: "taken" }, () => 7)).toBe(7);
  });

  it.each([
    ["unique", { duplicate: "taken" }, DuplicateError],
    ["trigger", { duplicate: "taken" }, DuplicateError],
    ["foreign_key", { missingReference: "missing" }, MissingReferenceError],
    ["foreign_key", { inUse: "in use" }, InUseError],
  ] as const)("maps a %s violation to %s", (kind, messages, type) => {
    const cause = new ConstraintError(kind, "raw");

    expect(() => translateConstraints(messages, failWith(cause))).toThrow(
      expect.objectContaining({ name: type.name, cause }),
    );
  });

  it("passes on violations without a matching message and other errors", () => {
    const check = new ConstraintError("check", "CHECK constraint failed");
    const unique = new ConstraintError("unique", "UNIQUE constraint failed");
    const foreignKey = new ConstraintError("foreign_key", "FOREIGN KEY constraint failed");
    const other = new Error("disk I/O error");

    expect(() => translateConstraints({ duplicate: "taken" }, failWith(check))).toThrow(check);
    expect(() => translateConstraints({ inUse: "in use" }, failWith(unique))).toThrow(unique);
    expect(() => translateConstraints({ duplicate: "taken" }, failWith(foreignKey))).toThrow(
      foreignKey,
    );
    expect(() => translateConstraints({ duplicate: "taken" }, failWith(other))).toThrow(other);
  });
});
