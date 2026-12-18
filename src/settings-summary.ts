/** The configuration in effect, as shown on the settings page. Secrets are only marked as set. */
import type { Config } from "./config.js";
import type { SettingsGroup } from "./web/views/manage-pages.js";

const UNITS: readonly (readonly [number, string])[] = [
  [86_400_000, "d"],
  [3_600_000, "h"],
  [60_000, "m"],
  [1000, "s"],
];

/** `0` → `off`, otherwise the largest whole unit, e.g. `30m`, `12h`, `90s`. */
export function formatDuration(ms: number): string {
  if (ms === 0) return "off";
  const [size, unit] = UNITS.find(([size]) => ms % size === 0) ?? [1, "ms"];
  return `${ms / size}${unit}`;
}

const list = (values: readonly { readonly text: string }[]) =>
  values.length === 0 ? "(none)" : values.map((value) => value.text).join(", ");
const isSet = (value: string | undefined) => (value === undefined ? "not set" : "set");

export function describeSettings(config: Config, providers: readonly string[]): SettingsGroup[] {
  return [
    {
      title: "Service",
      items: [
        { label: "Public URL (DDNS_BASE_URL)", value: config.baseUrl.href },
        { label: "Log level (DDNS_LOG_LEVEL)", value: config.logLevel },
        { label: "Trusted proxies (DDNS_TRUSTED_PROXIES)", value: list(config.trustedProxies) },
      ],
    },
    {
      title: "Update API",
      items: [
        { label: "Response style (DDNS_UPDATE_RESPONSE_STYLE)", value: config.updateResponseStyle },
        {
          label: "Credentials in the query (DDNS_ALLOW_QUERY_CREDENTIALS)",
          value: config.allowQueryCredentials ? "allowed" : "not allowed",
        },
      ],
    },
    {
      title: "DNS",
      items: [
        { label: "Mode (DDNS_PROVIDER_MODE)", value: config.providerMode },
        { label: "Providers in use", value: providers.join(", ") },
        {
          label: "Hetzner API token (DDNS_HETZNER_API_TOKEN)",
          value: isSet(config.hetznerApiToken),
        },
        {
          label: "Reconcile interval (DDNS_RECONCILE_INTERVAL)",
          value: formatDuration(config.reconcileIntervalMs),
        },
      ],
    },
    {
      title: "Webhooks",
      items: [
        { label: "App secret (DDNS_APP_SECRET)", value: isSet(config.appSecret) },
        {
          label: "Allowed private targets (DDNS_WEBHOOK_ALLOWED_TARGETS)",
          value: list(config.webhookAllowedTargets),
        },
      ],
    },
    {
      title: "Sessions",
      items: [
        {
          label: "Idle timeout (DDNS_SESSION_IDLE_TIMEOUT)",
          value: formatDuration(config.sessionIdleTimeoutMs),
        },
        {
          label: "Maximum age (DDNS_SESSION_MAX_AGE)",
          value: formatDuration(config.sessionMaxAgeMs),
        },
      ],
    },
    {
      title: "Data",
      items: [
        { label: "Database (DDNS_DATABASE_PATH)", value: config.databasePath },
        {
          label: "Log retention (DDNS_LOG_RETENTION_DAYS)",
          value: `${config.logRetentionDays} days`,
        },
        { label: "Backup directory (DDNS_BACKUP_DIR)", value: config.backupDir },
        {
          label: "Backups kept (DDNS_BACKUP_KEEP)",
          value: config.backupKeep === 0 ? "off" : String(config.backupKeep),
        },
      ],
    },
  ];
}
