import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig, devices } from "@playwright/test";
import { ADMIN, APP_SECRET, BASE_URL, E2E_PORT, INITIAL_PASSWORD } from "./e2e/fixtures.js";

/**
 * End-to-end smoke test with accessibility checks (axe) against the built app
 * (`npm run build` first), on a fresh database in dry-run mode.
 */
export default defineConfig({
  testDir: "e2e",
  workers: 1,
  forbidOnly: process.env["CI"] !== undefined,
  retries: process.env["CI"] === undefined ? 0 : 1,
  reporter: process.env["CI"] === undefined ? "list" : [["list"], ["html", { open: "never" }]],
  use: { baseURL: BASE_URL, trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "node dist/main.js",
    url: `${BASE_URL}/healthz`,
    reuseExistingServer: false,
    timeout: 30_000,
    env: {
      DDNS_HOST: "127.0.0.1",
      DDNS_PORT: String(E2E_PORT),
      DDNS_BASE_URL: BASE_URL,
      DDNS_DATABASE_PATH: join(mkdtempSync(join(tmpdir(), "ddns-e2e-")), "ddns.db"),
      DDNS_BACKUP_KEEP: "0",
      DDNS_PROVIDER_MODE: "dry-run",
      DDNS_APP_SECRET: APP_SECRET,
      DDNS_INITIAL_ADMIN_USERNAME: ADMIN,
      DDNS_INITIAL_ADMIN_PASSWORD: INITIAL_PASSWORD,
      DDNS_LOG_LEVEL: "warn",
    },
  },
});
