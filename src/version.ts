import { readFileSync } from "node:fs";

/** Reads the application version from package.json (one level above `src/` and `dist/`). */
export function readVersion(packageJsonUrl = new URL("../package.json", import.meta.url)): string {
  const { version } = JSON.parse(readFileSync(packageJsonUrl, "utf8")) as { version?: unknown };
  return typeof version === "string" ? version : "unknown";
}
