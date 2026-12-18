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
    });
  });

  it("reads all supported variables", () => {
    const config = loadConfig(
      {
        DDNS_PORT: "9000",
        DDNS_HOST: "127.0.0.1",
        DDNS_BASE_URL: "https://dyndns.example.com",
        DDNS_LOG_LEVEL: "debug",
      },
      noFiles,
    );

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
    expect(resolveFileVariables({ A_FILE: "/a" }, read("value\n\n"))["A"]).toBe("value\n");
    expect(resolveFileVariables({ A_FILE: "/a" }, read("value\r\n"))["A"]).toBe("value");
    expect(resolveFileVariables({ A_FILE: "/a" }, read("value"))["A"]).toBe("value");
  });

  it("removes the _FILE key and keeps all other keys", () => {
    expect(resolveFileVariables({ A_FILE: "/a", B: "b" }, read("a"))).toEqual({ A: "a", B: "b" });
  });

  it("rejects setting both NAME and NAME_FILE", () => {
    expect(
      configError(() => resolveFileVariables({ A: "x", A_FILE: "/a" }, read("y"))).issues,
    ).toEqual(["A: set either A or A_FILE, not both"]);
  });

  it("reports unreadable files, including non-Error failures", () => {
    const error = configError(() =>
      resolveFileVariables({ A_FILE: "/a", B_FILE: "/b" }, (path) => {
        if (path === "/a") throw new Error("permission denied");
        throw "boom";
      }),
    );

    expect(error.issues).toEqual([
      'A_FILE: cannot read "/a" (permission denied)',
      'B_FILE: cannot read "/b" (boom)',
    ]);
  });

  it("ignores a bare _FILE key and undefined values", () => {
    expect(resolveFileVariables({ _FILE: "/x", A_FILE: undefined }, noFiles)).toEqual({
      _FILE: "/x",
      A_FILE: undefined,
    });
  });
});
