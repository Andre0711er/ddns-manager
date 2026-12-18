import { describe, expect, it } from "vitest";
import { createTestDatabase } from "../../../../test/helpers/database.js";

describe("SqliteSettingsRepository", () => {
  it("stores, overwrites and reads values", () => {
    const { repositories } = createTestDatabase();

    expect(repositories.settings.get("reconcile_interval")).toBeNull();
    repositories.settings.set("reconcile_interval", "1h");
    repositories.settings.set("reconcile_interval", "2h");
    expect(repositories.settings.get("reconcile_interval")).toBe("2h");
  });
});

describe("createRepositories", () => {
  it("runs repository calls in one transaction", () => {
    const { repositories } = createTestDatabase();

    expect(() =>
      repositories.transaction(() => {
        repositories.settings.set("a", "1");
        throw new Error("abort");
      }),
    ).toThrow("abort");
    expect(repositories.settings.get("a")).toBeNull();
    expect(repositories.transaction(() => 7)).toBe(7);
  });
});
