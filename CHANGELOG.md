# Changelog

All notable changes to ddns-manager. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

Each release has a section `## X.Y.Z (YYYY-MM-DD)`; the release workflow uses it as the notes of the GitHub release.

## 1.0.0 (2026-12-18)

First release: a clean-room rewrite of a [docker-ddns-server](https://github.com/benjaminbear/docker-ddns-server) setup and its separate Hetzner sync middleware, in TypeScript with an htmx 4 web UI.

### Update API

- DynDNS2-compatible endpoints `/update`, `/nic/update`, `/v2/update` and `/v3/update` with HTTP Basic Auth; existing clients keep working unchanged.
- Dual-stack: A and AAAA records per host, set from `myip`, `myipv4`/`ipv4`, `myipv6`/`ipv6`/`ip6` or the caller's address; only the families sent are changed.
- Up to 20 host names per request, IDN host names, wildcard records per domain.
- Responses in the `dyndns2` style (`good <ip>`, `nochg <ip>`) or the `legacy` style of the Go original (`DDNS_UPDATE_RESPONSE_STYLE`).
- Non-public addresses are rejected unless the host allows them.

### DNS sync

- Event-driven instead of polling: every change goes into a transactional outbox and is pushed to Hetzner Cloud DNS right away; unchanged addresses cause no API call.
- Retries with backoff for up to 24 hours, honoring `Retry-After`.
- A reconciler compares every zone with one list call per zone, fixes differences and reports drift (`DDNS_RECONCILE_INTERVAL`).
- Only record sets that ddns-manager manages are touched; new ones get the label `managed-by: ddns-manager`.
- `dry-run` provider mode for shadow operation (`DDNS_PROVIDER_MODE`).

### Update scripts

- Ready-made update scripts per host: a shell script with curl, one with wget (GNU or BusyBox) and a PowerShell script for Windows, with copy and download buttons.
- They update only when the public address differs from the published records, for IPv4 and IPv6, and log changes and errors.
- They work without a local DNS resolver: lookups at public DNS servers given by address, the own address from DNS servers that answer with the caller's address, the update sent to the server's address from public DNS (curl `--resolve`, openssl as wget's fallback), each with several fallbacks.
- The update secret is kept as an encrypted copy (with `DDNS_APP_SECRET`), so the owner or an administrator can show the scripts again after entering their own password; the import from docker-ddns-server stores these copies too.

### Webhooks

- Signed `POST` requests following the Standard Webhooks specification for every DNS change and other events, with event filters per endpoint.
- Retries, a delivery log and test events in the admin UI.
- Endpoint secrets are stored encrypted; private targets and plain HTTP are blocked unless allowed (`DDNS_WEBHOOK_ALLOWED_TARGETS`).

### Web UI and accounts

- Server-rendered UI with htmx 4 (self-hosted and pinned) that also works without JavaScript, under a strict Content Security Policy.
- Pages for the dashboard, hosts with addresses, records and update log, CNAMEs, domains, webhooks, users, the audit log, the profile and the settings in effect.
- Ready-to-use client configurations for curl, FRITZ!Box, ddclient and inadyn, shown with each new update secret.
- User accounts with the roles `admin` and `user`, server-side sessions with idle and absolute timeouts, CSRF protection and an audit log of every admin action.
- Optional two-factor sign-in with TOTP and ten one-time recovery codes; administrators and the command line can reset it.

### Operations

- Import of hosts, CNAMEs and the update log from docker-ddns-server (`import-legacy`), safe to run again before the cutover.
- `dns:check` compares all records with Hetzner without changing anything.
- Command line for `user:create`, `user:reset-password` and `user:reset-2fa`.
- SQLite with versioned migrations, daily backups with rotation and log retention.
- Docker image for amd64 that runs as non-root on a read-only file system; every `DDNS_*` setting can come from a Docker secret (`_FILE`).
- Compose files and an operations guide for the deployment next to the old stack, shadow operation, cutover and rollback.

### Security

- Reviewed against OWASP ASVS level 2 ([SECURITY.md](docs/SECURITY.md)).
- Passwords and update secrets hashed with Argon2id; rate limits per address and per account; concurrent password checks are limited, so a flood of requests cannot exhaust the hashing threads.
- Tight HTTP limits for headers, request time and body size.
- Accessibility checked with axe (WCAG 2.1 A/AA) in an end-to-end test in CI.
