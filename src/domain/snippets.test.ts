import { describe, expect, it } from "vitest";
import { configSnippets } from "./snippets.js";

const input = {
  baseUrl: "https://dyndns.example.com/",
  fqdn: "home.dyndns.example.com",
  username: "home",
  secret: "S3cretValue",
};

describe("configSnippets", () => {
  it("covers curl, FRITZ!Box, ddclient and inadyn", () => {
    expect(configSnippets(input).map((s) => s.id)).toEqual([
      "curl",
      "fritzbox",
      "ddclient",
      "inadyn",
    ]);
  });

  it("builds dual-stack curl calls with quoted credentials", () => {
    const [curl] = configSnippets({ ...input, secret: "it's" });

    expect(curl?.content).toBe(
      [
        "curl -4 -fsS -u 'home:it'\\''s' 'https://dyndns.example.com/nic/update?hostname=home.dyndns.example.com'",
        "curl -6 -fsS -u 'home:it'\\''s' 'https://dyndns.example.com/nic/update?hostname=home.dyndns.example.com'",
      ].join("\n"),
    );
  });

  it("uses the FRITZ!Box placeholders for both address families", () => {
    const fritzbox = configSnippets(input)[1];

    expect(fritzbox?.content).toContain(
      "https://dyndns.example.com/nic/update?hostname=<domain>&myip=<ipaddr>&myipv6=<ip6addr>",
    );
    expect(fritzbox?.content).toContain("Password:    S3cretValue");
  });

  it("derives server and TLS for ddclient and inadyn from the base URL", () => {
    const [, , ddclient, inadyn] = configSnippets(input);
    expect(ddclient?.content).toContain("server=dyndns.example.com\nssl=yes");
    expect(inadyn?.content).toContain('ddns-server = "dyndns.example.com"');
    expect(inadyn?.content).toContain("ssl         = true");

    const [, , plainDdclient, plainInadyn] = configSnippets({
      ...input,
      baseUrl: "http://localhost:8080",
    });
    expect(plainDdclient?.content).toContain("server=localhost:8080\nssl=no");
    expect(plainInadyn?.content).toContain("ssl         = false");
  });
});
