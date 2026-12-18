# ddns-manager – Implementation plan

> **Status:** done up to the `v1.0.0` tag · **Date:** 2026-12-18
> Based on the [concept](CONCEPT.md). The checklists get ticked off during implementation.

---

## 1. Approach

- **Repository:** `github.com/Andre0711er/ddns-manager` (GPL-3.0). A clean-room rewrite with no code taken from the Go original (MIT); only the behavior of the update API is reproduced.
- **Branches:** one feature branch and one pull request per milestone (split further if needed). Merge only with green CI, squash merge into `main`.
- **Commits:** Conventional Commits (`feat:`, `fix:`, `test:`, `docs:` …), used to generate the changelog and SemVer tags.
- **Releases:** tag `vX.Y.Z` → image `ghcr.io/andre0711er/ddns-manager:X.Y.Z` (amd64 only; srv5 is amd64).
- **Definition of done per milestone:** features implemented, tests written, coverage gate green, docs updated, Docker image builds.

## 2. Milestones

```mermaid
flowchart LR
  M0["M0 Foundation"] --> M1["M1 Domain core"] --> M2["M2 Persistence"]
  M2 --> M3["M3 Update API"]
  M2 --> M6["M6 Users & auth"]
  M3 --> M4["M4 Events & Hetzner"] --> M5["M5 Webhooks"]
  M5 --> M7["M7 Admin UI"]
  M6 --> M7
  M7 --> M8["M8 Migration & deployment"] --> M9["M9 Hardening & release 1.0"]
  M9 --> M10["M10 Update scripts"]
```

| # | Milestone | Outcome | Size |
|---|---|---|---|
| M0 | Foundation | Runnable skeleton with `/healthz`, green CI, Docker image | S |
| M1 | Domain core | IP/hostname logic, DynDNS protocol, events, 100 % coverage | M |
| M2 | Persistence | Schema, migrations, repositories, outbox | M |
| M3 | Update API | DynDNS2-compatible endpoints incl. dual-stack | M |
| M4 | Events & Hetzner | Dispatcher, Hetzner provider, reconciler, sync status | L |
| M5 | Webhooks | Signed webhooks with retries and delivery log | M |
| M6 | Users & auth | Login, sessions, roles, CSRF, audit log | M |
| M7 | Admin UI | All pages with htmx 4, design system | L |
| M8 | Migration & deployment | Import, compose file for srv5, shadow operation, cutover | M |
| M9 | Hardening & release 1.0 | Security review, accessibility, docs, `v1.0.0` | S |
| M10 | Update scripts | Scripts for curl, wget and Windows, shown again after the password; part of 1.0 | M |

M3 and M6 are independent of each other and can run in parallel.

### M0 – Foundation ✅

- [x] `package.json` (ESM, `engines.node >= 24`; runtime image and CI use Node.js 26), `tsconfig.json` (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`)
- [x] Biome (lint + format, TypeScript/JSON only), `.editorconfig`
- [x] Vitest with `@vitest/coverage-v8`, thresholds 90 % overall, 100 % for `src/domain/**`
- [x] Hono skeleton with `/healthz` and `/readyz`, Zod config with `_FILE` support, pino logger with secret redaction, graceful shutdown; the remaining folders of the layout are created by the milestones that fill them
- [x] Multi-stage `Dockerfile` (build → slim runtime image, non-root, health check)
- [x] GitHub Actions: lint → typecheck → tests + coverage → build → Docker build + smoke test; coverage report as artifact; image push to GHCR on `v*` tags
- [x] Renovate, `README.md`, `CONTRIBUTING.md` (Renovate replaced by Dependabot in M9a/M9c)

### M1 – Domain core (`src/domain`) ✅

- [x] `ip.ts`: parse and normalize (RFC 5952), detect family, unwrap IPv4-mapped, classify (private, CGNAT, loopback, link-local, ULA, documentation, multicast, reserved); zone IDs and octets with leading zeros are rejected
- [x] `hostname.ts`: label/FQDN rules (RFC 1123, 63/253 characters, no all-numeric TLD), IDN → punycode incl. validation of `xn--` labels, zone-relative names (`home.dyndns` in `ma-it.net`, apex `@`), splitting an FQDN into host label + managed domain
- [x] `dyndns.ts`: parse parameters (`hostname` incl. lists, max. 20; `myip` incl. lists, `myipv4`/`ipv4`, `myipv6`/`ipv6`/`ip6`; empty values ignored; conflicting addresses rejected), caller-address fallback, format responses (`dyndns2` and `legacy` styles)
- [x] `records.ts`: desired state per host (A/AAAA/CNAME, TTL, wildcard) and diff against the actual state; TTL range 60–86,400 s
- [x] `events.ts`: event types, payload schemas (Zod), creation and validation of stored events; `ulid.ts`: ULID generation from an injected clock and random source
- [x] Tests: table-driven + `fast-check`, 100 % coverage. Property tests use Node.js as an oracle (`net.isIP` for parsing, the WHATWG URL serializer for RFC 5952 formatting).

Notes for later milestones:

- The minimum TTL is 60 s because the Hetzner Cloud API rejects lower values (checked against its OpenAPI spec). The Go original allowed 20 s; existing hosts use 60 s.
- Hetzner's `add_records` requires a given TTL to match the TTL of an existing RRSet. M4 must change the TTL separately (`change_ttl`).
- `2001::/23` (IETF protocol assignments, incl. Teredo) is classified as reserved and therefore rejected by default; a per-host override allows non-public addresses.

### M2 – Persistence (`src/infrastructure/db`) ✅

- [x] Schema for all tables from the concept as the first migration (`STRICT` tables, CHECK constraints, triggers that keep host and CNAME names apart); own migration runner with checksums, run automatically on startup; a database from a newer version is refused
- [x] SQLite setup: WAL, `foreign_keys=ON`, `busy_timeout`, `auto_vacuum=INCREMENTAL`, statement cache, nested transactions via savepoints (synchronous callbacks only; a failing COMMIT rolls back), constraint errors translated into `DuplicateError` / `MissingReferenceError` / `InUseError`
- [x] Repositories behind ports for domains, hosts, CNAMEs, update log, outbox, sync state and settings; outbox ordered by a sequence number, corrupt events are parked instead of blocking the others
- [x] Retention job (update log, processed events incl. their webhook deliveries, expired sessions) + `incremental_vacuum`, every 6 h
- [x] Backup job (`VACUUM INTO` into a temporary file, renamed when complete; rotation that only touches its own files): checked at startup and hourly, a new backup is taken when the newest is older than 24 h, so restarts do not push out older backups
- [x] Test helpers: fresh in-memory database per test, fake clock, factories for test data

Notes:

- Instead of Drizzle with `better-sqlite3`, the built-in `node:sqlite` with plain SQL is used: `better-sqlite3` is a native add-on whose install script npm 12 blocks (CI and Docker install with `--ignore-scripts`), and the stable Drizzle release does not support `node:sqlite` yet.
- Repositories for users, sessions, webhooks and the audit log follow with the milestones that need them (M5, M6); their tables already exist.
- SQLite reports `ON DELETE RESTRICT` violations with the trigger result code; the wrapper recognizes them by message.

### M3 – Update API ✅

- [x] Routes `/update`, `/nic/update`, `/v2/update`, `/v3/update` (GET), legacy `/ping`; `/readyz` checks the database
- [x] Basic Auth against Argon2id hashes (`node:crypto`, PHC format, OWASP parameters); a missing `Authorization` header gets a `401` challenge; optional query credentials (`DDNS_ALLOW_QUERY_CREDENTIALS`, off by default)
- [x] Client address from the TCP peer; `X-Forwarded-For` only from `DDNS_TRUSTED_PROXIES`, walked from the right
- [x] `UpdateService`: multiple hostnames, dual-stack, only the families sent change, `nochg` without event, non-public addresses rejected unless the host allows them, disabled families ignored, disabled hosts answer `nohost`
- [x] Address change, update log entry and outbox event `host.ip_changed` in one transaction
- [x] Rate limits (in memory, bounded to 100,000 keys per limiter): 10 failed logins per address and 15 min (IPv6 counted per /64), 30 failed logins per username and 15 min, 30 requests per host and minute → `abuse` with `Retry-After`, logged once per window; unknown users cost the same hashing work as known ones
- [x] Compatibility test suite with real request formats (curl, FRITZ!Box, ddclient, inadyn, OpenWRT, unreplaced placeholders) in both response styles

Notes:

- `DDNS_TRUSTED_PROXIES` is empty by default. Behind nginx-proxy it must be set to the proxy network (e.g. `172.16.0.0/12`), otherwise every update sees the proxy's private address and is rejected.
- A missing `Authorization` header is not counted as a failed login: clients such as ddclient only send credentials after the `401` challenge.
- Hosts are not created through the API yet; that comes with the admin UI (M7) and the legacy import (M8).
- The per-username limit is a trade-off: while a username is under a distributed attack, only addresses that logged in successfully for it (the last 16) are still accepted. A router whose address changes during such an attack is refused until the window ends. Generated secrets (≥ 128 bits) make the attack pointless anyway; the limit mainly protects weak passwords migrated from the Go system.
- Concurrent updates for the same host are compared against the host as stored inside the transaction, so they never both report a change.

### M4 – Event pipeline and Hetzner ✅

- [x] Outbox dispatcher: immediate processing via signal (after the commit) + 5 s interval fallback, backoff schedule, `Retry-After` (not `RateLimit-Reset`: it marks the full refill of the hourly budget, while the next request is allowed after about a second), give up after 24 h with `sync.failed`; stops cleanly on shutdown (running calls are aborted, their events stay due)
- [x] `HetznerCloudProvider`: read rrset, create (with label `managed-by: ddns-manager`), set (`set_records`), TTL (`change_ttl`), delete; list per zone with pagination; waits for the asynchronous actions; name mapping domain → zone/rr name
- [x] `DryRunProvider` and `DDNS_PROVIDER_MODE`
- [x] Maintain `sync_state` (now with the zone, migration 0002); reconciler (`DDNS_RECONCILE_INTERVAL`, one list call per zone, fix drift, `dns.drift_detected`)
- [x] Tests: scripted Hetzner API for every error case (401, 404, 429, 5xx, invalid bodies, timeouts, network errors, failed or stuck actions), backoff with a fake clock, dispatcher with fake timers

Notes:

- The Hetzner client gets `fetch` injected instead of using undici's `MockAgent`: no extra dependency, and the tests check the exact request sequence.
- DNS work never runs twice at the same time: event syncs and the reconciler share one lock, so neither can write a stale value over a newer one.
- The sync uses the current database state, not the event payload. A late retry of an old event therefore never brings back an old address.
- Only record sets the application manages are touched: those the database wants plus those `sync_state` remembers. Deletes run before writes, because a CNAME cannot coexist with other records of its name.
- The dry-run provider only remembers what the running process wrote. The reconciler therefore reports no drift for it; otherwise every restart would look like all records had vanished.
- In `dry-run` mode every domain goes to the dry-run provider and `sync_state` is kept under the provider name `dry-run`. Switching to `live` later therefore syncs everything for real, starting with the reconciler run at startup.
- Without `DDNS_HETZNER_API_TOKEN`, domains using Hetzner fail to sync with a clear error (visible in `sync_state` and the log); the service still starts.
- `allow_wildcard` on a domain means: every host and CNAME of the domain also gets `*.<name>` with the same values.
- Admin changes (`host.created`, `host.updated`, `host.deleted`, `cname.*`) are already handled by the sync; they are emitted once the admin UI exists (M7).

### M5 – Webhooks ✅

- [x] `WebhookService`: manage endpoints, event filters (event types or `*`), encrypted secrets (AES-256-GCM, key derived from `DDNS_APP_SECRET` with HKDF), secret rotation
- [x] Signing per Standard Webhooks (`webhook-id`, `webhook-timestamp`, `webhook-signature`), tested against the example vector of the specification
- [x] Delivery with a 10 s timeout through its own queue (`webhook_queue`, migration 0003, one row per endpoint and event) with the outbox retry schedule, delivery log with every attempt, redelivery, test event
- [x] SSRF protection: every resolved address is checked at connect time; private targets and plain HTTP only via `DDNS_WEBHOOK_ALLOWED_TARGETS`; no credentials in URLs, no redirects
- [x] Example receiver in the docs ([WEBHOOKS.md](WEBHOOKS.md))

Notes:

- The sender uses `node:http`/`node:https` instead of `fetch`, because only there a custom DNS lookup can check every address right before connecting. Literal IP addresses in URLs are checked separately, as they skip the lookup.
- The outbox handler only queues webhook deliveries; a separate worker sends them. Slow or dead endpoints therefore never hold up the DNS sync, and a receiver's `Retry-After` only delays its own deliveries. The outbox dispatcher and the webhook worker share one queue runner.
- Deleting or deactivating an endpoint stops its pending deliveries; a delivery that was in flight when the endpoint was deleted is dropped quietly.
- An endpoint only receives events that occurred after it was created, so a new endpoint is not flooded with retries of old events.
- Test events are stored (for the delivery log) but marked processed, so they reach only the endpoint they were sent to.
- Endpoints are managed through `WebhookService`; the admin UI for it follows in M7.
- `Retry-After` parsing moved into a shared module and only accepts real HTTP dates.

### M6 – Users and authentication ✅

- [x] `users`/`sessions`, login/logout, new session on every login (old one ended), idle (`DDNS_SESSION_IDLE_TIMEOUT`, 30 min) and absolute timeout (`DDNS_SESSION_MAX_AGE`, 12 h); only the SHA-256 of the session token is stored
- [x] CSRF middleware: `Sec-Fetch-Site`/`Origin` must name our origin (at least one must be present) and, once signed in, the session token must come as `X-CSRF-Token` header or `_csrf` form field
- [x] Roles `admin`/`user`, authorization enforced in the services (`UserService`, `WebhookService` take the acting user)
- [x] Bootstrap: CLI `user:create`/`user:reset-password`, initial admin via `DDNS_INITIAL_ADMIN_USERNAME`/`DDNS_INITIAL_ADMIN_PASSWORD(_FILE)`, forced password change
- [x] Login rate limit (10 failures per address and per account in 15 min; addresses that signed in to the account before stay allowed, so an attacker cannot lock the owner out), one error message for every reason, unknown users cost the same hashing work; form bodies are limited to 16 KB
- [x] Audit log (logins, logouts, password changes, user and webhook changes; diffs without secrets)
- [x] (M6b, optional) TOTP 2FA with recovery codes (done in M9b)

Notes:

- The sign-in pages are plain HTML for now (no styles, CSP-compatible); the design system and the other pages follow in M7.
- The cookie is `__Host-session` (`Secure`, `HttpOnly`, `SameSite=Lax`) when `DDNS_BASE_URL` is HTTPS, otherwise `ddns_session` without `Secure` (local development).
- Password rules follow NIST SP 800-63B: at least 12 characters (counted as characters, not bytes), at most 256, not the username, not trivially repetitive; no composition rules.
- The last active administrator can be neither demoted, disabled nor deleted, and administrators cannot demote, disable or delete themselves.
- Every response carries security headers (CSP `default-src 'self'`, `frame-ancestors 'none'`, `nosniff`, `Referrer-Policy`, `Permissions-Policy`); HSTS is left to the proxy.
- Ended sessions are removed hourly.
- The per-account limit counts username and email of one account together. While an account is under attack, only the last 16 addresses that signed in to it are accepted; signing in from a new address then has to wait until the window ends (the same trade-off as for the update API).

### M7 – Admin UI (htmx 4) ✅

M7 is split in two pull requests: **M7a** (foundation and the DynDNS pages) and **M7b** (the remaining pages).

- [x] htmx 4.0.2 self-hosted (pinned, served with a content hash and SRI), meta configuration, CSP-compliant (no inline scripts or styles, `includeIndicatorCSS:false`, no `hx-on`/`js:`)
- [x] Design system (CSS variables, light/dark via `prefers-color-scheme`, responsive, visible focus, skip link), layout, navigation, flash messages
- [x] Full pages for every request (boosted navigation swaps the body), `Vary: HX-Request`; live search via `hx-select`
- [x] Pages (M7a): login, password change, dashboard, hosts (list with live search, detail with records/sync state/updates, form), CNAMEs, domains, update log (filters, paging)
- [x] Pages (M7b): webhooks (list, form, deliveries, send test, send again, new secret), users (list, form, temporary passwords, reset, delete), audit log, profile (sessions), settings (read-only)
- [x] Inline validation (HTTP 422 with the form and errors at the fields); deletion via POST with `hx-confirm`
- [x] Config snippets (curl dual-stack, FRITZ!Box, ddclient, inadyn) with one-time secret display and copy buttons
- [ ] (M7b, optional) live updates via `hx-sse`
- [x] Tests: route and view tests (including escaping and ARIA attributes), `upgrade-check` of htmx in CI
- [x] Playwright smoke test (done in M9a, see there)

Notes (M7a):

- `DomainService` and `HostService` enforce the roles: admins manage everything; users see only the hosts they own and may change TTL, address families, description and the enabled state, and create a new update secret. Hosts of other users answer 404, not 403, so their existence does not leak.
- Every host and CNAME change writes an outbox event (`host.*`, `cname.*`), so DNS and webhooks follow at once. Deleting a host also emits `cname.deleted` for its CNAMEs, which the database removes with it.
- Views use the escaping `html` template tag instead of JSX: no build step, and every interpolation is escaped unless explicitly marked safe.
- Deletion uses a POST form with `hx-confirm` instead of `hx-delete`, so it also works without JavaScript (without the confirmation then).
- Sign-in and sign-out load full pages (`hx-boost="false"`), so the CSRF header on `<body>` is never left over from an old session.
- Addresses are not edited in the UI; they come from the update API (and the import in M8).

Notes (M7b):

- The settings page is read-only: the service is configured with environment variables, and the page shows the values in effect (secrets only as "set"/"not set").
- Webhook URLs appear in full only on the webhook's own pages; lists and the audit log show the origin, because paths often carry tokens.
- Temporary passwords and signing secrets are shown once, on a page that is not added to the browser history.
- Live updates via `hx-sse` (optional) are not part of M7; the dashboard shows the state at page load.
- Changing a domain's provider stops tracking its records at the old provider instead of deleting them there (switching to "dry run" must never wipe live DNS); the new `domain.updated` event then writes all records of the domain at the new provider.
- Pages rendered in answer to a post (a new secret, a form with errors) send `HX-Push-Url: false`, so a reload never asks for a POST-only URL; unknown paths get an HTML 404 page in the browser.

### M8 – Migration and deployment ✅

M8 is split in two pull requests: **M8a** (the import) and **M8b** (deployment on srv5).

- [x] (M8a) CLI `import-legacy`: reads the Go database read-only, creates domains (mapping `dyndns.ma-it.net` → Hetzner zone `ma-it.net`), splits `ip` by family, hashes plain-text passwords, carries over CNAMEs and logs; idempotent, with `--dry-run`
- [x] (M8b) Target compose file for srv5: [`deploy/srv5`](../deploy/srv5)
- [x] (M8b) BIND as its own container with the existing configuration
- [x] (M8b) IPv6 for `proxy-web`, including passing on the real client address (steps in the operations guide; applied on srv5 by the operator)
- [x] (M8b) Operations guide: deployment, backup/restore, rollback, token rotation ([OPERATIONS.md](OPERATIONS.md))
- [x] (M8b) Shadow operation that checks the imported names against Hetzner: CLI `dns:check`

Notes (M8a):

- The import works in two steps: a plan (which hashes the passwords, so it is async), then one transaction that writes everything with the usual outbox events and audit entries (`source: "legacy-import"`). A failure leaves the new database unchanged.
- Running it again brings existing hosts to the legacy TTL and leaves settings made in the new UI alone. Newer data here wins: an address is only taken if the legacy one is newer, and the legacy password only replaces a secret that came from an import (checked in the audit log). A run after the switch therefore cannot bring back stale values.
- Update log entries are imported once (the last imported legacy id is kept in `settings`). The update log is now ordered by time (`at`, then `id`), so imported entries sort in at their original time.
- A domain without a usable `--zone` stops the import as a whole; otherwise its log entries would be imported without their hosts for good.
- A legacy host whose address is not public (e.g. a private LAN address that was reported) gets "allow private addresses", so its next update is not refused.
- Rows that cannot be imported are skipped with a note: no password, invalid names, a name or update username already in use, a CNAME whose target was not imported.
- In `DDNS_PROVIDER_MODE=dry-run` every domain goes to the dry-run provider, so the reconciler does not read Hetzner. M8b adds `dns:check` for the comparison.

Notes (M8b):

- `dns:check` uses the new `DnsSyncService.compare`: one list call per zone, no writes, no changes to `sync_state`. It reports matching, missing and different record sets, plus record sets at a managed name that ddns-manager would leave alone (`extra`, e.g. an AAAA set by hand).
- The compose file lives in its own directory (`/opt/docker/ddns-manager`, project `ddns-manager`) instead of replacing the old one: both stacks can run side by side during shadow operation, and the old one stays untouched for a rollback. BIND has the compose profile `dns`, so it only starts after the old container has released port 53.
- No infrastructure details in the repository: listen addresses, the proxy subnets and the BIND options and zones stay on the server (`.env`, copied configuration files).
- The existing BIND configuration was checked with `named-checkconf` and a test start of the ISC image (BIND 9.20; the old container runs 9.18): no errors, no obsolete options. The ISC image runs as uid 53, so the zone directory starts empty and is transferred again.
- IPv6 at the proxy: nginx-proxy's template reads `ENABLE_IPV6` from the docker-gen container, not from the web container. The guide asks to check afterwards that IPv6 clients arrive with their real address, because `realip.conf` trusts the Docker range with `X-Forwarded-For`.
- During shadow operation the pilot stays in `dry-run`: in `live` mode the new reconciler and the old middleware would overwrite each other. Writing to Hetzner is checked right after the cutover.

### M9 – Hardening and release 1.0

M9 is split: **M9a** (hardening and tests), **M9b** (TOTP two-factor sign-in, decision 5, formerly M6b) and **M9c** (docs and release).

- [x] (M9a) Security review against OWASP ASVS (level 2, relevant chapters): [SECURITY.md](SECURITY.md)
- [x] (M9a) Abuse tests for the update API (rate limits, oversized/invalid parameters)
- [x] (M9a) Accessibility check (axe in Playwright), as part of an end-to-end smoke test in CI
- [x] (M9b) TOTP 2FA with recovery codes, optional per user
- [x] (M9c) Complete the docs: README (released image, command line), changelog, concept brought in line with the implementation, release process in CONTRIBUTING
- [x] (M9c) Release workflow: tag check, image push only after all tests, GitHub release from the changelog
- [ ] (M9c) Tag `v1.0.0` on `main` after all milestone pull requests are merged (including M10)

Notes (M9a):

- The review found one real weakness: failed logins were counted only after the Argon2id check, so a client could start thousands of checks in parallel before its limit applied and keep the thread pool busy for everyone. A `VerificationGate` now allows one check per address for the web login and the password change, four per address for the update API (several hosts behind one NAT; IPv6 per /64), and eight overall. Further attempts are refused at once: `911` with `Retry-After` in the update API (not `abuse`, after which DynDNS2 clients stop for good), "too many attempts" in the UI. Web login, update API and the password change share it.
- HTTP limits tighter than Node's defaults: 16 KB headers, 20 s for the headers, 30 s per request. Keep-alive is 65 s, longer than nginx's upstream keepalive (60 s), so nginx never reuses a connection Node has closed (502).
- CI: `npm audit` for runtime dependencies, Dependabot, and a Playwright job that runs the smoke test with axe (WCAG 2.1 A/AA) against the built app.
- Accessibility fixes found by axe: scrollable snippets and tables are focusable named regions; the green badge color has enough contrast.
- The ddns-manager container drops all Linux capabilities.

Notes (M9b):

- Setup on the profile page: QR code (inline SVG from `uqr`'s encoder, so the strict CSP stays as it is) and the key for typing, then a code and the password to confirm. Only then is it on; the recovery codes are shown once and the user's other sessions end. Requiring the password keeps someone with a stolen session from locking the owner out.
- Sign-in in two steps: after the password, a challenge (random token, only its hash kept in memory, 5 minutes, 5 wrong codes) goes into a `SameSite=Strict` cookie limited to `/login`; the code then opens the session. The audit entry of the sign-in records whether a TOTP or a recovery code was used.
- Each TOTP code works once (`users.totp_last_step`), so a code seen over someone's shoulder cannot be replayed within its 30 s. Wrong codes count towards the account limit (with the known-address exemption of the password step) and a per-user code limit; wrong passwords on the profile page are limited the same way.
- Recovery codes are stored as HMAC-SHA-256 under a key derived from the app secret: about 49 bits per code would be crackable from a plain hash in a leaked database.
- The TOTP secret is encrypted with the app secret like webhook secrets; without `DDNS_APP_SECRET` the profile page explains that it is not available. A changed app secret locks such users out until a reset (operations guide).
- Resets: administrators for other users (user page), `user:reset-2fa` for everyone (command line). Administrators turn their own off on the profile page with their password.


Notes (M9c):

- `package.json` is at `1.0.0`; the app logs this version at startup and the image label carries it.
- CI on a `v*` tag first checks that the tag matches `package.json` and that `CHANGELOG.md` has a section for it. The image is pushed only after the unit, end-to-end and accessibility tests have passed, then a GitHub release gets the changelog section as notes.
- Dependabot (added in M9a) replaces Renovate, which never ran here: Dependabot needs no app installation. `renovate.json` is removed.
- The concept described Hono JSX, `@node-rs/argon2` and undici's `MockAgent`; the implementation uses an escaping `html` template tag, Argon2id from `node:crypto` and an injected `fetch`. The concept's tables now say so.

### M10 – Update scripts

Added after M9c on request, before the `v1.0.0` tag: the update script used so far on the clients becomes part of the UI.

- [x] Update scripts per host: POSIX shell with curl, POSIX shell with wget (GNU and BusyBox), PowerShell for Windows (`src/domain/update-scripts.ts`), with copy and download buttons
- [x] Independent of the local DNS resolver: lookups at public resolvers by address, own address from DNS servers that answer with the caller's address, update to the server's address from public DNS (curl `--resolve`, `openssl s_client` as wget's fallback); each step with fallbacks
- [x] Update only when an address differs from the published record; log file with rotation; only the address families the host has enabled
- [x] Encrypted copy of the update secret (`hosts.update_secret_enc`, migration `0006`), written on create, new secret and legacy import
- [x] "Client configuration" page: shows the scripts again after the user's own password (limited, one check at a time, audited as `host.secret_shown`)
- [x] Tests: the shell scripts run in a sandbox with stubs for `dig`, `nslookup`, `curl`, `wget` and `openssl`; the PowerShell script runs with `pwsh` (preinstalled on GitHub's runners, skipped where it is missing) with stubs for `Resolve-DnsName` and `curl.exe`; the end-to-end test shows the page again and downloads a script

Notes (M10):

- Storing the update secret reversibly is a deliberate trade-off (SECURITY.md, gaps): the update API keeps checking the Argon2id hash; the copy needs the app secret, which is not in the database or its backups.
- The own address comes first from DNS (OpenDNS `myip.opendns.com`, Google `o-o.myaddr.l.google.com`, Cloudflare `whoami.cloudflare`), queried at the servers' addresses: this needs neither a resolver nor a working web service. ipify and icanhazip follow; their host names are IPv4- or IPv6-only, which also works for clients that cannot choose the address family (PowerShell).
- wget cannot be told an address. Its script therefore tries the local resolver first and then `openssl s_client` with certificate and host name checks. Without openssl and without a local resolver it cannot reach the server; the curl script is the better choice there.
- The PowerShell script needs `curl.exe` (Windows 10 1803 and later) to reach the server without the local resolver; without it, it falls back to `Invoke-WebRequest`. The scripts are ASCII only, as Windows PowerShell 5.1 reads files without BOM as ANSI.

---

## 3. Migration and cutover on srv5

### 3.1 Target layout (sketch)

Implemented in [`deploy/srv5`](../deploy/srv5) and described in [OPERATIONS.md](OPERATIONS.md); it differs from this sketch in its own directory `/opt/docker/ddns-manager` and the compose profile `dns` for BIND.

```yaml
services:
  ddns-manager:
    image: ghcr.io/andre0711er/ddns-manager:1.0.0
    restart: always
    mem_limit: 256m
    read_only: true
    environment:
      - DDNS_BASE_URL=https://dyndns.ma-it.net
      - DDNS_DATABASE_PATH=/data/ddns-manager.db
      - DDNS_APP_SECRET_FILE=/run/secrets/app_secret
      - DDNS_HETZNER_API_TOKEN_FILE=/run/secrets/hetzner_token
      - DDNS_PROVIDER_MODE=live
      - DDNS_TRUSTED_PROXIES=172.16.0.0/12
      - VIRTUAL_HOST=dyndns.ma-it.net
      - VIRTUAL_PORT=8080
      - LETSENCRYPT_HOST=dyndns.ma-it.net
    volumes:
      - ./data:/data
    secrets: [app_secret, hetzner_token]

  bind:
    image: internetsystemsconsortium/bind9:9.20
    restart: always
    ports: []   # same port 53 bindings as the current "ddns" service
    volumes:
      - ./bind/named.conf.options:/etc/bind/named.conf.options:ro
      - ./bind/named.conf.local:/etc/bind/named.conf.local:ro
      - ./bind/cache:/var/cache/bind

secrets:
  app_secret:
    file: ./secrets/app_secret
  hetzner_token:
    file: ./secrets/hetzner_token

networks:
  default:
    name: proxy
    external: true
```

The Hetzner token moves from `.env` into a secret file. The BIND image's layout (paths, UID) is checked against the concrete image in M8.

### 3.2 Steps

1. **Backup:** archive `/opt/docker/dyndns` (compose file, `.env`, `ddns.db`, `bind-data`) and export the Hetzner zone `ma-it.net`.
2. **Test BIND first:** start the new BIND container on an alternate port and verify that the internal zones (`*.ma-it.lan`, reverse zones) transfer and that recursion from the internal networks works. The zone `dyndns.ma-it.net` is not carried over (see decision 1).
3. **Shadow operation:** run `ddns-manager` under a temporary vhost (e.g. `dyndns-next.ma-it.net`), import a copy of the legacy database, `DDNS_PROVIDER_MODE=dry-run`. `dns:check` reads from Hetzner and shows whether the name mapping matches the existing records exactly.
4. **Pilot:** create a test host `test.dyndns.ma-it.net` in live mode and verify updates over IPv4 and IPv6 as well as webhooks to a test receiver.
5. **Cutover** (maintenance window of about 15 min):
   1. Stop `ddns`, `application` and `application-builder` (do not remove them)
   2. Start `bind` with the production port 53 bindings, test the internal resolver
   3. Final import (current IPs), switch `VIRTUAL_HOST` to `dyndns.ma-it.net`, `DDNS_PROVIDER_MODE=live`
   4. Trigger the reconciler manually, trigger one update per site, watch the logs
6. **Observation** (1–2 weeks): old containers, images and database stay in place.
   **Rollback:** stop the new services and start the old compose file. The old middleware then reconciles Hetzner with the old database state again; the next client update corrects any differences.
7. **Cleanup:** remove the old services, the middleware directory and build images; archive the backup.

### 3.3 Clients

- **Existing curl scripts keep working unchanged** (same URL, same credentials). Check beforehand whether they test for the exact text `good` (see decision 3).
- **Enable IPv6:** add a second call with `curl -6`, or send `myipv6=` (examples in the concept, section 3.6). This requires `proxy-web` to be reachable over IPv6.

---

## 4. Risks

| Risk | Mitigation |
|---|---|
| An incompatible response format breaks client scripts | `legacy` response style, compatibility test suite, pilot with a test host |
| A wrong name mapping overwrites unrelated records in `ma-it.net` | Explicit zone configuration, dry-run shadow operation, provider only writes rrsets of managed hosts |
| Hetzner API limits or changes | Event-driven instead of polling, one list call per zone, backoff, adapter isolated and tested |
| Splitting out BIND disrupts internal DNS/VPN | Test on an alternate port first, rollback path, maintenance window |
| IPv6 at the proxy yields wrong client addresses | Verify the Docker IPv6 setup separately in M8; until then, IPv6 via `myipv6` |
| htmx 4 is young (4.0.x, npm tag `next`) | Pin the version, self-host, `upgrade-check` in CI, use documented features only |
| Data loss | Outbox, WAL, daily backup, restore tested as part of the operations guide |

---

## 5. Decisions

Each question had a recommendation, implemented unless decided otherwise. The last column says where 1.0 stands.

| # | Question | Recommendation | In 1.0 |
|---|---|---|---|
| 1 | BIND zone `dyndns.ma-it.net`: remove it or keep maintaining it via RFC 2136? | **Remove it.** It is not delegated, Hetzner is authoritative; internal clients resolve through the forwarders. | Removed; no RFC 2136 provider. |
| 2 | Roles: only `admin`, or also `user` (own hosts)? | **Both** – part of the data model from the start, little extra effort. | Both. |
| 3 | Response format: DynDNS2-compliant (`good <ip>`, `nochg <ip>`) or legacy (`good`)? | **DynDNS2**, unless the curl scripts check for exactly `good`; otherwise `legacy`. | Both styles, `dyndns2` by default. Before the cutover, check the client scripts and set `DDNS_UPDATE_RESPONSE_STYLE=legacy` if one compares the answer with exactly `good`. |
| 4 | CSS: custom design system, Pico CSS or Tailwind v4? | **Small custom design system** – no build step, full control. | Custom design system. |
| 5 | TOTP 2FA already in 1.0? | **Yes, optional per user** (M6b). | Yes, done in M9b. |
| 6 | Public or private repository? | Determines how many infrastructure details may appear in the docs. | Public. Listen addresses, proxy subnets and the BIND options and zones stay on the server; the repository names only public host names and uses placeholder addresses. |
| 7 | Which webhook receivers exactly (e.g. n8n, ntfy, Zabbix)? | Clarify, to shape event filters and example payloads accordingly. | Not tied to a receiver: Standard Webhooks with event filters per endpoint and a generic example receiver ([WEBHOOKS.md](WEBHOOKS.md)). Receiver-specific formats can follow when a receiver needs them. |
| 8 | UI language: English only, or English plus a German translation? | **English** as the default; strings are centralized, so German can be added later. | English. |
