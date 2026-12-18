import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";
import { describeSettings, formatDuration } from "./settings-summary.js";

describe("formatDuration", () => {
  it.each([
    [0, "off"],
    [90_000, "90s"],
    [1_800_000, "30m"],
    [43_200_000, "12h"],
    [86_400_000, "1d"],
    [1500, "1500ms"],
  ])("%i ms → %s", (ms, text) => {
    expect(formatDuration(ms)).toBe(text);
  });
});

describe("describeSettings", () => {
  it("lists the values in effect without revealing secrets", () => {
    const config = loadConfig(
      {
        DDNS_HETZNER_API_TOKEN: "very-secret-token",
        DDNS_APP_SECRET: "x".repeat(40),
        DDNS_TRUSTED_PROXIES: "172.16.0.0/12",
        DDNS_BACKUP_KEEP: "0",
        DDNS_RECONCILE_INTERVAL: "0",
      },
      () => "",
    );

    const groups = describeSettings(config, ["dry-run", "hetzner"]);
    const values = Object.fromEntries(
      groups.flatMap((g) => g.items.map((i) => [i.label, i.value])),
    );

    expect(groups.map((g) => g.title)).toEqual([
      "Service",
      "Update API",
      "DNS",
      "Webhooks",
      "Sessions",
      "Data",
    ]);
    expect(values).toMatchObject({
      "Trusted proxies (DDNS_TRUSTED_PROXIES)": "172.16.0.0/12",
      "Credentials in the query (DDNS_ALLOW_QUERY_CREDENTIALS)": "not allowed",
      "Providers in use": "dry-run, hetzner",
      "Hetzner API token (DDNS_HETZNER_API_TOKEN)": "set",
      "Reconcile interval (DDNS_RECONCILE_INTERVAL)": "off",
      "App secret (DDNS_APP_SECRET)": "set",
      "Allowed private targets (DDNS_WEBHOOK_ALLOWED_TARGETS)": "(none)",
      "Idle timeout (DDNS_SESSION_IDLE_TIMEOUT)": "30m",
      "Backups kept (DDNS_BACKUP_KEEP)": "off",
    });
    expect(JSON.stringify(groups)).not.toContain("very-secret-token");
  });

  it("marks missing secrets and shows enabled options", () => {
    const config = loadConfig({ DDNS_ALLOW_QUERY_CREDENTIALS: "true" }, () => "");
    const values = Object.fromEntries(
      describeSettings(config, ["dry-run"]).flatMap((g) => g.items.map((i) => [i.label, i.value])),
    );

    expect(values["Hetzner API token (DDNS_HETZNER_API_TOKEN)"]).toBe("not set");
    expect(values["Credentials in the query (DDNS_ALLOW_QUERY_CREDENTIALS)"]).toBe("allowed");
    expect(values["Backups kept (DDNS_BACKUP_KEEP)"]).toBe("7");
  });
});
