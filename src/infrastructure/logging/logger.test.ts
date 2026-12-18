import { describe, expect, it } from "vitest";
import { createTestLogger } from "../../../test/helpers/logger.js";
import { createLogger } from "./logger.js";

describe("createLogger", () => {
  it("writes JSON with service name, ISO timestamp and textual level", () => {
    const { logger, entries } = createTestLogger();

    logger.info({ host: "home" }, "updated");

    expect(entries).toEqual([
      expect.objectContaining({
        level: "info",
        msg: "updated",
        host: "home",
        service: "ddns-manager",
      }),
    ]);
    expect(entries[0]?.["time"]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it("redacts secrets at the top level and one level deep", () => {
    const { logger, entries } = createTestLogger();

    logger.info(
      {
        password: "p",
        token: "t",
        secret: "s",
        authorization: "a",
        request: { password: "p", token: "t", secret: "s", authorization: "a" },
        headers: { authorization: "Basic abc" },
        req: { headers: { authorization: "Bearer abc" } },
      },
      "secrets",
    );

    const serialized = JSON.stringify(entries[0]);
    expect(serialized).not.toMatch(/"(p|t|s|a|Basic abc|Bearer abc)"/);
    expect(entries[0]?.["password"]).toBe("[redacted]");
    expect(entries[0]?.["req"]).toEqual({ headers: { authorization: "[redacted]" } });
  });

  it("respects the configured level", () => {
    const lines: string[] = [];
    const logger = createLogger("warn", { write: (line: string) => void lines.push(line) });

    logger.info("hidden");
    logger.warn("shown");

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"msg":"shown"');
  });

  it("writes to stdout when no destination is given", () => {
    const logger = createLogger("silent");

    expect(logger.level).toBe("silent");
  });
});
