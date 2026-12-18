import { describe, expect, it } from "vitest";
import { type Cidr, parseCidr } from "../domain/ip.js";
import { resolveClientIp } from "./client-ip.js";

const cidrs = (...texts: string[]): Cidr[] =>
  texts.map((text) => {
    const cidr = parseCidr(text);
    if (cidr === null) throw new Error(`test setup: ${text}`);
    return cidr;
  });

const PROXY_NET = cidrs("172.16.0.0/12", "127.0.0.1");

describe("resolveClientIp", () => {
  it("uses the peer when no proxy is trusted, ignoring forged headers", () => {
    expect(
      resolveClientIp({ peer: "203.0.113.7", forwardedFor: "1.2.3.4", trustedProxies: [] })?.text,
    ).toBe("203.0.113.7");
  });

  it("uses the peer when it is not a trusted proxy", () => {
    expect(
      resolveClientIp({ peer: "198.51.100.1", forwardedFor: "1.2.3.4", trustedProxies: PROXY_NET })
        ?.text,
    ).toBe("198.51.100.1");
  });

  it("takes the forwarded address from a trusted proxy", () => {
    expect(
      resolveClientIp({
        peer: "172.18.0.5",
        forwardedFor: "203.0.113.7",
        trustedProxies: PROXY_NET,
      })?.text,
    ).toBe("203.0.113.7");
  });

  it("walks the chain from the right and skips every trusted hop", () => {
    expect(
      resolveClientIp({
        peer: "172.18.0.5",
        forwardedFor: "10.9.9.9, 203.0.113.7 ,172.18.0.9, 127.0.0.1",
        trustedProxies: PROXY_NET,
      })?.text,
    ).toBe("203.0.113.7");
  });

  it("ignores spoofed entries left of the first untrusted address", () => {
    expect(
      resolveClientIp({
        peer: "172.18.0.5",
        forwardedFor: "1.1.1.1, 203.0.113.7",
        trustedProxies: PROXY_NET,
      })?.text,
    ).toBe("203.0.113.7");
  });

  it("handles IPv6 clients and IPv4-mapped peers", () => {
    expect(
      resolveClientIp({
        peer: "::ffff:172.18.0.5",
        forwardedFor: "2001:db8::1",
        trustedProxies: PROXY_NET,
      })?.text,
    ).toBe("2001:db8::1");
  });

  it("stops at the last trusted hop when an entry is not an address", () => {
    expect(
      resolveClientIp({
        peer: "172.18.0.5",
        forwardedFor: "unknown, 172.18.0.9",
        trustedProxies: PROXY_NET,
      })?.text,
    ).toBe("172.18.0.9");
  });

  it("returns the leftmost hop when every hop is trusted", () => {
    expect(
      resolveClientIp({
        peer: "172.18.0.5",
        forwardedFor: " , 172.18.0.9",
        trustedProxies: PROXY_NET,
      })?.text,
    ).toBe("172.18.0.9");
  });

  it("returns the peer when there is no header", () => {
    expect(
      resolveClientIp({ peer: "172.18.0.5", forwardedFor: undefined, trustedProxies: PROXY_NET })
        ?.text,
    ).toBe("172.18.0.5");
  });

  it("returns null without a usable peer address", () => {
    expect(
      resolveClientIp({ peer: undefined, forwardedFor: "203.0.113.7", trustedProxies: PROXY_NET }),
    ).toBeNull();
    expect(
      resolveClientIp({ peer: "/var/run/socket", forwardedFor: undefined, trustedProxies: [] }),
    ).toBeNull();
  });
});
