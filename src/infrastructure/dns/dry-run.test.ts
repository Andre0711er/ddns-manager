import { describe, expect, it } from "vitest";
import { createTestLogger } from "../../../test/helpers/logger.js";
import { DryRunProvider } from "./dry-run.js";

const home = { name: "home.example.com", type: "A", ttl: 60, values: ["9.9.9.9"] } as const;

describe("DryRunProvider", () => {
  it("logs writes and deletes and reflects them in list", async () => {
    const { logger, entries } = createTestLogger();
    const provider = new DryRunProvider(logger);

    expect(provider.persistent).toBe(false);
    expect(await provider.list("example.com")).toEqual([]);
    await provider.upsert("example.com", home);
    await provider.upsert("example.com", { ...home, values: ["1.1.1.1"] });
    expect(await provider.list("example.com")).toEqual([{ ...home, values: ["1.1.1.1"] }]);
    expect(await provider.list("example.org")).toEqual([]);

    await provider.remove("example.com", home.name, "A");
    await provider.remove("example.org", home.name, "A");
    expect(await provider.list("example.com")).toEqual([]);

    expect(entries.map((e) => e.msg)).toEqual([
      "dry run: would write record set",
      "dry run: would write record set",
      "dry run: would delete record set",
      "dry run: would delete record set",
    ]);
    expect(entries[0]).toMatchObject({
      level: "info",
      zone: "example.com",
      name: "home.example.com",
      type: "A",
      ttl: 60,
      values: ["9.9.9.9"],
    });
  });

  it("keeps its own copy of the values", async () => {
    const { logger } = createTestLogger();
    const provider = new DryRunProvider(logger);
    const values = ["9.9.9.9"];

    await provider.upsert("example.com", { ...home, values });
    values.push("1.1.1.1");

    expect((await provider.list("example.com"))[0]?.values).toEqual(["9.9.9.9"]);
  });
});
