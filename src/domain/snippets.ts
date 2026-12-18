/**
 * Ready-to-use client configurations for a host, shown with a new update
 * secret or after the owner confirmed their password. All of them use the
 * DynDNS2 endpoint `/nic/update`; the full update scripts are in update-scripts.ts.
 */

import { shellQuote } from "./update-scripts.js";

export interface SnippetInput {
  /** Public base URL of the service, e.g. `https://dyndns.example.com`. */
  readonly baseUrl: string;
  readonly fqdn: string;
  readonly username: string;
  readonly secret: string;
}

export interface Snippet {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly content: string;
}

export function configSnippets({ baseUrl, fqdn, username, secret }: SnippetInput): Snippet[] {
  const base = baseUrl.replace(/\/+$/, "");
  const url = new URL(base);
  const updateUrl = `${base}/nic/update?hostname=${encodeURIComponent(fqdn)}`;
  const credentials = shellQuote(`${username}:${secret}`);
  return [
    {
      id: "curl",
      title: "curl (IPv4 and IPv6)",
      description:
        "One call per address family; the server takes the address the request comes from.",
      content: [
        `curl -4 -fsS -u ${credentials} ${shellQuote(updateUrl)}`,
        `curl -6 -fsS -u ${credentials} ${shellQuote(updateUrl)}`,
      ].join("\n"),
    },
    {
      id: "fritzbox",
      title: "FRITZ!Box",
      description:
        "Internet → Permit Access → DynDNS, provider “User-defined”. The FRITZ!Box fills in the placeholders.",
      content: [
        `Update URL:  ${base}/nic/update?hostname=<domain>&myip=<ipaddr>&myipv6=<ip6addr>`,
        `Domain name: ${fqdn}`,
        `Username:    ${username}`,
        `Password:    ${secret}`,
      ].join("\n"),
    },
    {
      id: "ddclient",
      title: "ddclient",
      description: "Add to /etc/ddclient.conf.",
      content: [
        "protocol=dyndns2",
        "use=web",
        `server=${url.host}`,
        `ssl=${url.protocol === "https:" ? "yes" : "no"}`,
        `login=${username}`,
        `password='${secret}'`,
        fqdn,
      ].join("\n"),
    },
    {
      id: "inadyn",
      title: "inadyn",
      description: "Add to /etc/inadyn.conf.",
      content: [
        "custom ddns-manager {",
        `    username    = "${username}"`,
        `    password    = "${secret}"`,
        `    ddns-server = "${url.host}"`,
        `    ddns-path   = "/nic/update?hostname=%h&myip=%i"`,
        `    ssl         = ${url.protocol === "https:" ? "true" : "false"}`,
        `    hostname    = "${fqdn}"`,
        "}",
      ].join("\n"),
    },
  ];
}
