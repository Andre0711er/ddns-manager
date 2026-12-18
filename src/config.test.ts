import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig, resolveFileVariables } from "./config.js";

const noFiles = (path: string): string => {
  throw new Error(`unexpected read of ${path}`);
};

function configError(run: () => unknown): ConfigError {
  try {
    run();
  } catch (error) {
    if (error instanceof ConfigError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected a ConfigError");
}

describe("loadConfig", () => {
  it("applies defaults for an empty environment", () => {
    const config = loadConfig({}, noFiles);

    expect(config).toEqual({
      port: 8080,
      host: undefined,
      baseUrl: new URL("http://localhost:8080"),
      logLevel: "info",
      databasePath: "data/ddns-manager.db",
      logRetentionDays: 90,
      backupDir: "data/backups",
      backupKeep: 7,
      trustedProxies: [],
      updateResponseStyle: "dyndns2",
      allowQueryCredentials: false,
      providerMode: "live",
      hetznerApiToken: undefined,
      reconcileIntervalMs: 3_600_000,
      appSecret: undefined,
      webhookAllowedTargets: [],
      sessionIdleTimeoutMs: 1_800_000,
      sessionMaxAgeMs: 43_200_000,
      initialAdmin: undefined,
    });
  });

  it("reads all supported variables", () => {
    const config = loadConfig(
      {
        DDNS_PORT: "9000",
        DDNS_HOST: "127.0.0.1",
        DDNS_BASE_URL: "https://dyndns.example.com",
        DDNS_LOG_LEVEL: "debug",
        DDNS_DATABASE_PATH: "/data/db.sqlite",
        DDNS_LOG_RETENTION_DAYS: "30",
        DDNS_BACKUP_DIR: "/data/backups",
        DDNS_BACKUP_KEEP: "0",
      },
      noFiles,
    );

    expect(config.databasePath).toBe("/data/db.sqlite");
    expect(config.logRetentionDays).toBe(30);
    expect(config.backupDir).toBe("/data/backups");
    expect(config.backupKeep).toBe(0);

    expect(config.port).toBe(9000);
    expect(config.host).toBe("127.0.0.1");
    expect(config.baseUrl.href).toBe("https://dyndns.example.com/");
    expect(config.logLevel).toBe("debug");
  });

  it("ignores unrelated variables", () => {
    expect(loadConfig({ PATH: "/usr/bin", HOME: "/root" }, noFiles).port).toBe(8080);
  });

  it.each([
    ["0", 0],
    ["65535", 65_535],
  ])("accepts port %s", (value, expected) => {
    expect(loadConfig({ DDNS_PORT: value }, noFiles).port).toBe(expected);
  });

  it.each(["-1", "65536", "80.5", "http"])("rejects port %s", (value) => {
    expect(configError(() => loadConfig({ DDNS_PORT: value }, noFiles)).issues).toEqual([
      expect.stringMatching(/^DDNS_PORT: /),
    ]);
  });

  it.each(["ftp://example.com", "not a url", "example.com"])("rejects base URL %s", (value) => {
    expect(configError(() => loadConfig({ DDNS_BASE_URL: value }, noFiles)).issues).toEqual([
      expect.stringMatching(/^DDNS_BASE_URL: /),
    ]);
  });

  it("rejects an unknown log level", () => {
    expect(configError(() => loadConfig({ DDNS_LOG_LEVEL: "verbose" }, noFiles)).issues).toEqual([
      expect.stringMatching(/^DDNS_LOG_LEVEL: /),
    ]);
  });

  it.each([
    ["DDNS_LOG_RETENTION_DAYS", "0"],
    ["DDNS_BACKUP_KEEP", "-1"],
    ["DDNS_DATABASE_PATH", ""],
  ])("rejects %s=%j", (name, value) => {
    expect(configError(() => loadConfig({ [name]: value }, noFiles)).issues).toEqual([
      expect.stringMatching(new RegExp(`^${name}: `)),
    ]);
  });

  it("parses the update API options", () => {
    const config = loadConfig(
      {
        DDNS_TRUSTED_PROXIES: " 172.16.0.0/12, 127.0.0.1 ,,fd00::/8 ",
        DDNS_UPDATE_RESPONSE_STYLE: "legacy",
        DDNS_ALLOW_QUERY_CREDENTIALS: "true",
      },
      noFiles,
    );

    expect(config.trustedProxies.map((cidr) => cidr.text)).toEqual([
      "172.16.0.0/12",
      "127.0.0.1/32",
      "fd00::/8",
    ]);
    expect(config.updateResponseStyle).toBe("legacy");
    expect(config.allowQueryCredentials).toBe(true);
  });

  it("parses the DNS sync options", () => {
    const config = loadConfig(
      {
        DDNS_PROVIDER_MODE: "dry-run",
        DDNS_HETZNER_API_TOKEN_FILE: "/run/secrets/hetzner",
        DDNS_RECONCILE_INTERVAL: "15m",
      },
      () => "token-value\n",
    );

    expect(config.providerMode).toBe("dry-run");
    expect(config.hetznerApiToken).toBe("token-value");
    expect(config.reconcileIntervalMs).toBe(900_000);
  });

  it.each([
    ["0", 0],
    ["90s", 90_000],
    [" 2 h ", 7_200_000],
    ["1d", 86_400_000],
    ["7d", 604_800_000],
  ])("reads the reconcile interval %j", (value, ms) => {
    expect(loadConfig({ DDNS_RECONCILE_INTERVAL: value }, noFiles).reconcileIntervalMs).toBe(ms);
  });

  it.each([["30s"], ["1"], ["1w"], ["-1h"], ["soon"], ["8d"], ["30d"], ["169h"]])(
    "rejects the reconcile interval %j",
    (value) => {
      expect(
        configError(() => loadConfig({ DDNS_RECONCILE_INTERVAL: value }, noFiles)).issues,
      ).toEqual([
        `DDNS_RECONCILE_INTERVAL: "${value}" is not a duration between 60s and 7d (e.g. 30m, 1h) or 0`,
      ]);
    },
  );

  it.each([
    ["DDNS_PROVIDER_MODE", "shadow"],
    ["DDNS_HETZNER_API_TOKEN", "  "],
  ])("rejects %s=%j", (name, value) => {
    expect(configError(() => loadConfig({ [name]: value }, noFiles)).issues).toEqual([
      expect.stringMatching(new RegExp(`^${name}: `)),
    ]);
  });

  it("parses the webhook options", () => {
    const config = loadConfig(
      {
        DDNS_APP_SECRET_FILE: "/run/secrets/app_secret",
        DDNS_WEBHOOK_ALLOWED_TARGETS: "10.0.0.5, fd00::/8",
      },
      () => `${"x".repeat(40)}\n`,
    );

    expect(config.appSecret).toBe("x".repeat(40));
    expect(config.webhookAllowedTargets.map((cidr) => cidr.text)).toEqual([
      "10.0.0.5/32",
      "fd00::/8",
    ]);
  });

  it("rejects a short app secret and invalid webhook targets", () => {
    expect(
      configError(() =>
        loadConfig(
          { DDNS_APP_SECRET: "too-short", DDNS_WEBHOOK_ALLOWED_TARGETS: "n8n.internal" },
          noFiles,
        ),
      ).issues,
    ).toEqual([
      "DDNS_APP_SECRET: must have at least 32 characters",
      'DDNS_WEBHOOK_ALLOWED_TARGETS: "n8n.internal" is not an IP address or CIDR range',
    ]);
  });

  it("parses the session and initial admin options", () => {
    const config = loadConfig(
      {
        DDNS_SESSION_IDLE_TIMEOUT: "15m",
        DDNS_SESSION_MAX_AGE: "8h",
        DDNS_INITIAL_ADMIN_USERNAME: " admin ",
        DDNS_INITIAL_ADMIN_PASSWORD_FILE: "/run/secrets/admin_password",
      },
      () => "first-start-password\n",
    );

    expect(config.sessionIdleTimeoutMs).toBe(900_000);
    expect(config.sessionMaxAgeMs).toBe(28_800_000);
    expect(config.initialAdmin).toEqual({ username: "admin", password: "first-start-password" });
  });

  it.each([
    [
      { DDNS_INITIAL_ADMIN_USERNAME: "admin" },
      "DDNS_INITIAL_ADMIN_USERNAME and DDNS_INITIAL_ADMIN_PASSWORD must be set together",
    ],
    [
      { DDNS_INITIAL_ADMIN_PASSWORD: "secret" },
      "DDNS_INITIAL_ADMIN_USERNAME and DDNS_INITIAL_ADMIN_PASSWORD must be set together",
    ],
    [
      { DDNS_SESSION_IDLE_TIMEOUT: "0" },
      "DDNS_SESSION_IDLE_TIMEOUT and DDNS_SESSION_MAX_AGE cannot be turned off",
    ],
    [
      { DDNS_SESSION_MAX_AGE: "0" },
      "DDNS_SESSION_IDLE_TIMEOUT and DDNS_SESSION_MAX_AGE cannot be turned off",
    ],
    [
      { DDNS_SESSION_IDLE_TIMEOUT: "2h", DDNS_SESSION_MAX_AGE: "1h" },
      "DDNS_SESSION_IDLE_TIMEOUT must not be longer than DDNS_SESSION_MAX_AGE",
    ],
  ])("rejects %j", (env, issue) => {
    expect(configError(() => loadConfig(env, noFiles)).issues).toEqual([issue]);
  });

  it("reports every invalid trusted proxy", () => {
    expect(
      configError(() =>
        loadConfig({ DDNS_TRUSTED_PROXIES: "10.0.0.0/8, proxy, 1.2.3.4/40" }, noFiles),
      ).issues,
    ).toEqual([
      'DDNS_TRUSTED_PROXIES: "proxy" is not an IP address or CIDR range',
      'DDNS_TRUSTED_PROXIES: "1.2.3.4/40" is not an IP address or CIDR range',
    ]);
  });

  it.each([
    ["DDNS_UPDATE_RESPONSE_STYLE", "plain"],
    ["DDNS_ALLOW_QUERY_CREDENTIALS", "maybe"],
  ])("rejects %s=%j", (name, value) => {
    expect(configError(() => loadConfig({ [name]: value }, noFiles)).issues).toEqual([
      expect.stringMatching(new RegExp(`^${name}: `)),
    ]);
  });

  it("rejects an empty host", () => {
    expect(configError(() => loadConfig({ DDNS_HOST: "" }, noFiles)).issues).toEqual([
      expect.stringMatching(/^DDNS_HOST: /),
    ]);
  });

  it("reports every invalid variable at once", () => {
    const error = configError(() =>
      loadConfig({ DDNS_PORT: "x", DDNS_LOG_LEVEL: "loud" }, noFiles),
    );

    expect(error.issues).toHaveLength(2);
    expect(error.message).toContain("Invalid configuration:\n  - DDNS_PORT:");
    expect(error.message).toContain("\n  - DDNS_LOG_LEVEL:");
    expect(error.name).toBe("ConfigError");
  });

  it("resolves values from _FILE variables", () => {
    const files: Record<string, string> = { "/run/secrets/port": "9100\n" };

    const config = loadConfig({ DDNS_PORT_FILE: "/run/secrets/port" }, (path) => {
      const content = files[path];
      if (content === undefined) throw new Error("ENOENT");
      return content;
    });

    expect(config.port).toBe(9100);
  });

  it("uses the real file system by default", () => {
    expect(() => loadConfig({ DDNS_PORT_FILE: "/definitely/missing/file" })).toThrow(
      /DDNS_PORT_FILE: cannot read "\/definitely\/missing\/file"/,
    );
  });
});

describe("resolveFileVariables", () => {
  const read = (content: string) => () => content;

  it("strips exactly one trailing newline (LF or CRLF)", () => {
    expect(resolveFileVariables({ DDNS_A_FILE: "/a" }, read("value\n\n"))["DDNS_A"]).toBe(
      "value\n",
    );
    expect(resolveFileVariables({ DDNS_A_FILE: "/a" }, read("value\r\n"))["DDNS_A"]).toBe("value");
    expect(resolveFileVariables({ DDNS_A_FILE: "/a" }, read("value"))["DDNS_A"]).toBe("value");
  });

  it("removes the _FILE key and keeps all other keys", () => {
    expect(resolveFileVariables({ DDNS_A_FILE: "/a", B: "b" }, read("a"))).toEqual({
      DDNS_A: "a",
      B: "b",
    });
  });

  it("rejects setting both NAME and NAME_FILE", () => {
    expect(
      configError(() => resolveFileVariables({ DDNS_A: "x", DDNS_A_FILE: "/a" }, read("y"))).issues,
    ).toEqual(["DDNS_A: set either DDNS_A or DDNS_A_FILE, not both"]);
  });

  it("reports unreadable files, including non-Error failures", () => {
    const error = configError(() =>
      resolveFileVariables({ DDNS_A_FILE: "/a", DDNS_B_FILE: "/b" }, (path) => {
        if (path === "/a") throw new Error("permission denied");
        throw "boom";
      }),
    );

    expect(error.issues).toEqual([
      'DDNS_A_FILE: cannot read "/a" (permission denied)',
      'DDNS_B_FILE: cannot read "/b" (boom)',
    ]);
  });

  it("ignores a bare DDNS__FILE key and undefined values", () => {
    expect(resolveFileVariables({ DDNS__FILE: "/x", DDNS_A_FILE: undefined }, noFiles)).toEqual({
      DDNS__FILE: "/x",
      DDNS_A_FILE: undefined,
    });
  });

  it("leaves foreign *_FILE variables alone, even if their file does not exist", () => {
    const env = { SSL_CERT_FILE: "/missing/ca.pem", AWS_CONFIG_FILE: "/missing", DDNS_FILE: "/x" };

    expect(resolveFileVariables(env, noFiles)).toEqual(env);
    expect(loadConfig(env, noFiles).port).toBe(8080);
  });
});
