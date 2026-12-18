/**
 * Golden tests: update requests as real DynDNS clients send them, and the
 * answers they expect. Each case states the client's documented URL template.
 */
import { describe, expect, it } from "vitest";
import { createUpdateApi, FQDN, PASSWORD, USERNAME } from "../helpers/update-api.js";

interface ClientCase {
  readonly client: string;
  /** Path and query as the client sends them. */
  readonly path: string;
  readonly userAgent: string;
  /** Peer address of the request. */
  readonly peer: string;
  readonly dyndns2: string;
  readonly legacy: string;
}

const CASES: readonly ClientCase[] = [
  {
    // current setup: `curl -u user:pass "https://dyndns.ma-it.net/update?hostname=…"`
    client: "curl script without address (caller address is used)",
    path: `/update?hostname=${FQDN}`,
    userAgent: "curl/8.14.1",
    peer: "9.9.9.9",
    dyndns2: "good 9.9.9.9\n",
    legacy: "good\n",
  },
  {
    client: "curl script over IPv6 (`curl -6`)",
    path: `/update?hostname=${FQDN}`,
    userAgent: "curl/8.14.1",
    peer: "2620:fe::fe",
    dyndns2: "good 2620:fe::fe\n",
    legacy: "good\n",
  },
  {
    // FRITZ!Box user-defined provider: /nic/update?hostname=<domain>&myip=<ipaddr>&myipv6=<ip6addr>
    client: "FRITZ!Box with both families",
    path: `/nic/update?hostname=${FQDN}&myip=1.1.1.1&myipv6=2606:4700:4700::1111`,
    userAgent: "Fritz!Box DDNS/1.0.1",
    peer: "1.1.1.1",
    dyndns2: "good 1.1.1.1,2606:4700:4700::1111\n",
    legacy: "good\n",
  },
  {
    client: "FRITZ!Box without IPv6 (empty <ip6addr>)",
    path: `/nic/update?hostname=${FQDN}&myip=1.1.1.1&myipv6=`,
    userAgent: "Fritz!Box DDNS/1.0.1",
    peer: "1.1.1.1",
    dyndns2: "good 1.1.1.1\n",
    legacy: "good\n",
  },
  {
    // ddclient, protocol=dyndns2
    client: "ddclient",
    path: `/nic/update?system=dyndns&hostname=${FQDN}&myip=1.1.1.1&wildcard=OFF&mx=&backmx=NO&offline=NO`,
    userAgent: "ddclient/3.11.2",
    peer: "1.1.1.1",
    dyndns2: "good 1.1.1.1\n",
    legacy: "good\n",
  },
  {
    // inadyn, plugin default@dyndns.org pointed at a custom server
    client: "inadyn",
    path: `/nic/update?hostname=${FQDN}&myip=1.1.1.1`,
    userAgent: "inadyn/2.12.0",
    peer: "1.1.1.1",
    dyndns2: "good 1.1.1.1\n",
    legacy: "good\n",
  },
  {
    // OpenWRT ddns-scripts: http://[USERNAME]:[PASSWORD]@host/nic/update?hostname=[DOMAIN]&myip=[IP]
    client: "OpenWRT with use_ipv6=1",
    path: `/nic/update?hostname=${FQDN}&myip=2606:4700:4700::1111`,
    userAgent: "Wget/1.21.4",
    peer: "2606:4700:4700::1111",
    dyndns2: "good 2606:4700:4700::1111\n",
    legacy: "good\n",
  },
  {
    client: "router with an unreplaced placeholder",
    path: `/nic/update?hostname=${FQDN}&myip=%3Cipaddr%3E`,
    userAgent: "router",
    peer: "9.9.9.9",
    dyndns2: "badrequest\n",
    legacy: "good\n",
  },
];

const auth = `Basic ${Buffer.from(`${USERNAME}:${PASSWORD}`).toString("base64")}`;

describe.each(["dyndns2", "legacy"] as const)("client compatibility (%s style)", (style) => {
  it.each(CASES)("$client", async (testCase) => {
    const { request } = await createUpdateApi({ style });

    const res = await request(testCase.path, {
      headers: { authorization: auth, "user-agent": testCase.userAgent },
      peer: testCase.peer,
    });

    expect(await res.text()).toBe(testCase[style]);
  });

  it("answers an unchanged second update with nochg (dyndns2) or good (legacy)", async () => {
    const { request } = await createUpdateApi({ style });
    const init = { headers: { authorization: auth }, peer: "9.9.9.9" };

    await request(`/nic/update?hostname=${FQDN}`, init);
    const res = await request(`/nic/update?hostname=${FQDN}`, init);

    expect(await res.text()).toBe(style === "dyndns2" ? "nochg 9.9.9.9\n" : "good\n");
  });

  it("answers one line per hostname (dyndns2) or a single badauth (legacy)", async () => {
    const { request } = await createUpdateApi({ style });

    const res = await request(
      `/nic/update?hostname=${FQDN},other.dyndns.example.com&myip=1.1.1.1`,
      {
        headers: { authorization: auth },
      },
    );

    expect(await res.text()).toBe(style === "dyndns2" ? "good 1.1.1.1\nnohost\n" : "badauth\n");
  });
});
