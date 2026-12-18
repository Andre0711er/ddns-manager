import { describe, expect, it } from "vitest";
import type { UpdateLogEntry } from "../../domain/entities.js";
import { updateTable } from "./pages.js";

describe("updateTable", () => {
  it("names hosts it does not know by their id", () => {
    const entry: UpdateLogEntry = {
      id: 1,
      hostId: 7,
      at: "2026-12-18T09:00:00.000Z",
      result: "good",
      message: "",
      sentIpv4: null,
      sentIpv6: null,
      callerIp: null,
      userAgent: null,
    };

    expect(updateTable([entry], new Map()).value).toContain('<a href="/hosts/7">#7</a>');
  });
});
