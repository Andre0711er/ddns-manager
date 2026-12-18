import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };
import { readVersion } from "./version.js";

function packageJson(content: string): URL {
  const file = join(mkdtempSync(join(tmpdir(), "ddns-version-")), "package.json");
  writeFileSync(file, content);
  return pathToFileURL(file);
}

describe("readVersion", () => {
  it("reads the version of this package by default", () => {
    expect(readVersion()).toBe(pkg.version);
  });

  it("reads the version from the given package.json", () => {
    expect(readVersion(packageJson('{"version":"1.2.3"}'))).toBe("1.2.3");
  });

  it("returns 'unknown' when the version is missing or not a string", () => {
    expect(readVersion(packageJson("{}"))).toBe("unknown");
    expect(readVersion(packageJson('{"version":1}'))).toBe("unknown");
  });
});
