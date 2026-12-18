# ddns-manager

Self-hosted DynDNS manager written in TypeScript with an htmx 4 web UI.
It replaces a [docker-ddns-server](https://github.com/benjaminbear/docker-ddns-server) setup plus a separate Hetzner sync middleware.

- DynDNS2-compatible update API (`/update`, `/nic/update`, `/v2/update`, `/v3/update`)
- Dual-stack: A and AAAA records per host
- Real user accounts with sessions, roles and audit log
- Event-driven sync to Hetzner Cloud DNS, plus signed webhooks on every change
- Optional two-factor sign-in (TOTP) with recovery codes
- Import from docker-ddns-server, with clients keeping their credentials
- Fully unit-tested, with coverage gates enforced in CI

Release notes are in the [changelog](CHANGELOG.md).

## Quick start

Requirements: Node.js 26, as pinned in `.nvmrc` (CI and the Docker image use it too). Node.js 24 works, but may differ in details such as URL/IDN handling.

```bash
nvm use
npm ci
npm run dev
```

The server listens on port 8080; `GET /healthz` answers `{"status":"ok"}`.

With Docker, from the released image (amd64):

```bash
docker run -d --name ddns-manager -p 8080:8080 -v ddns-data:/data ghcr.io/andre0711er/ddns-manager:1.0.0
docker exec ddns-manager node dist/cli/main.js user:create admin --admin
```

The second command prints a temporary password for the first sign-in at `http://localhost:8080/login`.

Or build it yourself with `docker build -t ddns-manager .`. A complete deployment behind nginx-proxy, with secrets and BIND, is in [`deploy/srv5`](deploy/srv5) and the [operations guide](docs/OPERATIONS.md).

## Configuration

All settings are environment variables. Each one can also be read from a file (Docker secrets) by appending `_FILE`, e.g. `DDNS_PORT_FILE=/run/secrets/port`. Only `DDNS_*` variables are resolved this way.

| Variable | Default | Description |
|---|---|---|
| `DDNS_PORT` | `8080` | HTTP port |
| `DDNS_HOST` | – | Listen address; unset means all interfaces (IPv4 and IPv6 where available) |
| `DDNS_BASE_URL` | `http://localhost:8080` | Public URL of the service |
| `DDNS_LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent` |
| `DDNS_DATABASE_PATH` | `data/ddns-manager.db` | SQLite database; created and migrated on startup |
| `DDNS_LOG_RETENTION_DAYS` | `90` | Days to keep the update log and processed events |
| `DDNS_BACKUP_DIR` | `data/backups` | Directory for the daily backups |
| `DDNS_BACKUP_KEEP` | `7` | Number of backups to keep; `0` disables backups |
| `DDNS_TRUSTED_PROXIES` | – | Comma-separated IPs/CIDR ranges of reverse proxies whose `X-Forwarded-For` is trusted, e.g. `172.16.0.0/12` |
| `DDNS_UPDATE_RESPONSE_STYLE` | `dyndns2` | `dyndns2` (`good <ip>`, `nochg <ip>`) or `legacy` (plain `good`, like the Go original) |
| `DDNS_ALLOW_QUERY_CREDENTIALS` | `false` | Also accept `username`/`password` query parameters for clients without Basic Auth |
| `DDNS_PROVIDER_MODE` | `live` | `live` writes to the DNS providers; `dry-run` only logs the changes it would make (shadow operation) |
| `DDNS_HETZNER_API_TOKEN` | – | Hetzner Cloud API token with write access to the DNS zones; best passed as `DDNS_HETZNER_API_TOKEN_FILE` |
| `DDNS_APP_SECRET` | – | At least 32 random characters; key for encrypting stored secrets. Required for webhooks, two-factor sign-in and showing a client configuration again; best passed as `DDNS_APP_SECRET_FILE` |
| `DDNS_WEBHOOK_ALLOWED_TARGETS` | – | Comma-separated IPs/CIDR ranges that webhooks may reach although they are private, or over plain HTTP (e.g. an internal n8n) |
| `DDNS_SESSION_IDLE_TIMEOUT` | `30m` | A web session ends after this long without a request |
| `DDNS_SESSION_MAX_AGE` | `12h` | A web session ends this long after the sign-in |
| `DDNS_INITIAL_ADMIN_USERNAME` / `DDNS_INITIAL_ADMIN_PASSWORD` | – | Creates this administrator on a start without any users; the password must be changed at the first sign-in. Best pass the password as `DDNS_INITIAL_ADMIN_PASSWORD_FILE` |
| `DDNS_RECONCILE_INTERVAL` | `1h` | How often every zone is compared with the provider (`15m`, `1h`, `1d`, …, between `1m` and `7d`); `0` turns it off |

In the Docker image, `data/` points to the `/data` volume.

## Update API

DynDNS2-compatible endpoints: `GET /update`, `/nic/update`, `/v2/update`, `/v3/update` with HTTP Basic Auth (update username and secret of the host).

```bash
# IPv4 and IPv6 of the calling machine, one call per family
curl -4 -fsS -u "$DDNS_USER:$DDNS_SECRET" "https://dyndns.example.com/nic/update?hostname=home.dyndns.example.com"
curl -6 -fsS -u "$DDNS_USER:$DDNS_SECRET" "https://dyndns.example.com/nic/update?hostname=home.dyndns.example.com"

# explicit addresses
curl -fsS -u "$DDNS_USER:$DDNS_SECRET" "https://dyndns.example.com/nic/update?hostname=home.dyndns.example.com&myip=203.0.113.7&myipv6=2001:db8::1"
```

Address parameters: `myip` (IPv4, IPv6 or both comma-separated), `myipv4`/`ipv4`, `myipv6`/`ipv6`/`ip6`. Without any, the caller's address is used. Only the families sent are changed; non-public addresses are rejected unless the host allows them.

## Update scripts

For each host the UI offers ready-made update scripts, filled in with the host name and its credentials:

| Script | For | Needs |
|---|---|---|
| Shell script with curl | Linux, macOS, routers; run from cron | `curl`, and `dig` or `nslookup` |
| Shell script with wget | Systems without curl (GNU or BusyBox wget) | `wget`, and `dig` or `nslookup`; `openssl` when the local resolver may be down |
| PowerShell script | Windows 10 1803 or later; run from the task scheduler | Windows PowerShell 5.1 or PowerShell 7 (uses the built-in `curl.exe`) |

Each run compares the public IPv4 and IPv6 address with the published A and AAAA records and sends one update only when they differ; changes and errors go to a log file. The scripts do not depend on the local DNS resolver:

- **Lookups** go to public DNS servers given by address (Cloudflare, Google, Quad9, OpenDNS; IPv4 first, then IPv6), one after the other until one answers.
- **The own address** comes from DNS servers that answer with the caller's address (OpenDNS, Google, Cloudflare), so no name has to be resolved; web services (ipify, icanhazip) are the fallback, reached at the addresses the public DNS servers give.
- **The update** goes to the server's IPv4 address from the public DNS servers, then its IPv6 address, and only last through the local resolver. curl and `curl.exe` use `--resolve`, which keeps certificate checks for the server's name; the wget script uses `openssl s_client` with the same check when wget cannot resolve the name.

Install instructions (cron line, Windows scheduled task, file permissions) are at the top of each script. The shell scripts log to `ddns-update-<host>.log` in the home directory of the user running them, the PowerShell script next to itself. The scripts contain the update secret: keep them readable for their owner only. They hand it to curl and GNU wget through standard input or a private file, never on the command line, so other local users cannot read it from the process list; only BusyBox wget has no way around that.

## DNS sync

Every change (a new address from the update API, a change in the admin UI, an import) is written to an outbox in the same database transaction and pushed to the domain's DNS provider right away. The client gets its `good` as soon as the change is stored; it does not wait for Hetzner.

- **Retries:** after 10 s, 30 s, 2 min, 10 min, 1 h and then every 6 h; a longer `Retry-After` from Hetzner is honored. After 24 h the event is given up and a `sync.failed` event is recorded.
- **Reconciler:** every `DDNS_RECONCILE_INTERVAL` (and at startup), each zone is read with one list call and compared with the database. Differences are fixed; records that were in sync before and changed anyway are reported as `dns.drift_detected`.
- **Only own records:** the application only touches record sets it manages: those its hosts and CNAMEs need, plus those it wrote before. Other records in the zone are never changed. New record sets get the label `managed-by: ddns-manager`.
- **Name mapping:** each domain names its zone, e.g. domain `dyndns.example.com` in zone `example.com` gives the record `home.dyndns` for host `home`. If the domain allows wildcards, every host and CNAME also gets `*.<name>`.

## Web UI

Sign in at `/` with an account (see below). The UI shows a dashboard, the hosts with their addresses, DNS records and update log, CNAMEs and the update log; administrators also manage domains, webhooks (with delivery log and test events) and users, and see the audit log and the settings in effect. Every user can see and end their sessions on the profile page. A new host or a new update secret is shown with the [update scripts](#update-scripts) and ready-to-use configurations for curl, FRITZ!Box, ddclient and inadyn. With `DDNS_APP_SECRET` set, an encrypted copy of the update secret is kept, so the host's owner or an administrator can show this page again under "Client configuration" after entering their own password (recorded in the audit log).

The UI is server-rendered HTML with [htmx](https://htmx.org) 4 (self-hosted, pinned) and works without JavaScript; with it, navigation and forms update in place. A strict Content Security Policy allows no inline scripts or styles.

## Users and sign-in

The web UI (`/login`) uses accounts with the roles `admin` and `user`. Create the first administrator either with `DDNS_INITIAL_ADMIN_USERNAME`/`DDNS_INITIAL_ADMIN_PASSWORD` or on the command line:

```bash
docker compose exec ddns-manager node dist/cli/main.js user:create admin --admin
```

The command prints a temporary password that must be changed at the first sign-in. `user:reset-password <name>` replaces a forgotten password the same way. Sessions are stored server-side, end after 30 minutes without activity or 12 hours after the sign-in, and every admin action is recorded in the audit log.

Every user can turn on two-factor sign-in on the profile page: a code from an authenticator app (TOTP) in addition to the password, with ten one-time recovery codes. It needs `DDNS_APP_SECRET`, which encrypts the TOTP secret. Administrators reset it for users who lost their device; `user:reset-2fa <name>` does the same on the command line, also for a locked-out administrator.

## Import from docker-ddns-server

`import-legacy` takes over hosts, CNAMEs and the update log from the SQLite database of the Go [docker-ddns-server](https://github.com/benjaminbear/docker-ddns-server). Clients keep working unchanged: each host keeps its update username and password (now stored as an Argon2id hash), and the single `ip` column goes to IPv4 or IPv6 by its family. Work on a copy of `ddns.db`; the import only reads it.

```bash
docker compose run --rm -v "$PWD/ddns.db.copy:/import/ddns.db:ro" ddns-manager \
  node dist/cli/main.js import-legacy /import/ddns.db --zone dyndns.example.com=example.com --dry-run
```

- `--zone <domain>=<zone>` names the DNS zone of each legacy domain that does not exist yet (`dyndns.example.com` lives in the zone `example.com`). Without it nothing is imported. New domains get the provider given with `--provider` (`hetzner` by default) and the most common TTL of their hosts.
- `--dry-run` lists what would be created or changed, plus notes on rows that are skipped (no password, invalid name, a name or update username already in use) and values that had to change (TTLs outside 60–86400 s).
- The import can run again, e.g. right before the switch: existing hosts get the legacy TTL, and the legacy address if it is newer than the one here. The legacy password replaces the update secret only if that secret came from an import, not if it was made in the new UI. Other settings changed in the new UI (owner, description, address families) stay. Update log entries are imported only once and appear in the update log at their original time.
- Every change goes through the outbox like a change in the UI, so the DNS sync and webhooks see it; addresses that were in use but are not public get "allow private addresses" set.

`dns:check` then compares the records of all hosts and CNAMEs with Hetzner without changing anything, also in `DDNS_PROVIDER_MODE=dry-run`. It needs `DDNS_HETZNER_API_TOKEN`; exit code `0` means everything matches. The whole migration is described in the [operations guide](docs/OPERATIONS.md).

## Webhooks

Endpoints receive the events they subscribe to as signed `POST` requests following the [Standard Webhooks](https://www.standardwebhooks.com) specification, with retries and a delivery log. Private targets and plain HTTP are blocked unless allowed by `DDNS_WEBHOOK_ALLOWED_TARGETS`. Details, payloads and an example receiver: [docs/WEBHOOKS.md](docs/WEBHOOKS.md). Endpoints are managed in the admin UI under Webhooks.

## Command line

The image contains a command line for tasks outside the web UI. In a compose setup: `docker compose exec ddns-manager node dist/cli/main.js <command>`; locally after `npm run build`: `npm run cli -- <command>`.

| Command | Purpose |
|---|---|
| `user:create <name> [--email <address>] [--admin]` | Create a user with a temporary password, printed once |
| `user:reset-password <name>` | Replace a forgotten password with a temporary one |
| `user:reset-2fa <name>` | Turn off two-factor sign-in for a user who lost their device |
| `import-legacy <ddns.db> --zone <domain>=<zone>… [--provider hetzner\|dry-run] [--dry-run]` | Import from docker-ddns-server (see above) |
| `dns:check` | Compare all records with the DNS provider without changing anything |

## Development

| Command | Purpose |
|---|---|
| `npm run dev` | Start with auto-reload |
| `npm run check` | Lint, typecheck and tests with coverage (same as CI) |
| `npm run test:watch` | Tests in watch mode |
| `npm run format` | Format and apply safe lint fixes |
| `npm run build` | Compile to `dist/` |
| `npm run test:e2e` | End-to-end smoke test with accessibility checks against `dist/` (after `npm run build`; once: `npx playwright install chromium`) |

See [CONTRIBUTING.md](CONTRIBUTING.md) for conventions.

## Documentation

- [Concept](docs/CONCEPT.md) – analysis of the current system, architecture, data model, security, testing strategy
- [Implementation plan](docs/IMPLEMENTATION_PLAN.md) – milestones, migration and cutover, risks, decisions
- [Webhooks](docs/WEBHOOKS.md) – events, delivery, signature verification with an example receiver, SSRF protection
- [Security](docs/SECURITY.md) – review against OWASP ASVS level 2, gaps and decisions, accessibility
- [Operations](docs/OPERATIONS.md) – deployment on srv5, shadow operation, cutover, rollback, IPv6 at the proxy, backups, secret rotation
- [Changelog](CHANGELOG.md) – changes per release

## License

GPL-3.0, see [LICENSE](LICENSE).
