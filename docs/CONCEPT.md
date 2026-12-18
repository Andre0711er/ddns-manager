# ddns-manager – Concept

> **Status:** implemented in 1.0.0 · **Date:** 2026-12-18
> Where the implementation differs from this concept, the [implementation plan](IMPLEMENTATION_PLAN.md) notes it per milestone; the [README](../README.md) describes the released behavior.
> Rewrite of the DynDNS management on srv5 in TypeScript with htmx 4.
> The implementation plan is in [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md).

---

## 1. Current state (analysis)

### 1.1 Running setup on srv5 (`/opt/docker/dyndns`)

| Service | Based on | Responsibility |
|---|---|---|
| `ddns` | `bbaerthlein/docker-ddns-server` (Go/Echo, GORM) + BIND 9 in the same container | Admin UI and update API (`:8080` behind nginx-proxy on `dyndns.ma-it.net`), SQLite `ddns.db`, writes to the local BIND zone `dyndns.ma-it.net` via `nsupdate` |
| `application` | in-house TypeScript middleware (`node-cron`, `sqlite3`) | Reads `ddns.db` read-only **every minute**, queries the Hetzner Cloud DNS API **once per host** and, on mismatch, sets the A record and TTL in the zone `ma-it.net` (record name `<host>.dyndns`) |
| `application-builder` | `node:lts` | Runs `npm install` for the middleware |

Key findings:

- **Hetzner is authoritative, not BIND.** In the Hetzner zone `ma-it.net`, `dyndns.ma-it.net` is a CNAME to `srv5.ma-it.net`. There is no NS delegation. The hosts exist as `<host>.dyndns` records directly in the Hetzner zone. The local BIND zone `dyndns.ma-it.net` is irrelevant to the outside world and only gets mirrored to Hetzner through the middleware.
- **BIND has a second, independent job:** It is a secondary for the internal zones (`*.ma-it.lan`, reverse zones) and the recursive resolver for internal networks (VPN). It listens on port 53 (localhost, VPN address, public IPv4/IPv6). This must keep working after the replacement.
- **Data:** 3 hosts, 0 CNAMEs, A records only, TTL 60. Clients are `curl` scripts (user agent `curl/8.x`).
- **The update endpoint is not reachable over IPv6:** `dyndns.ma-it.net` has an AAAA record (via the CNAME), but `proxy-web` is bound to the IPv4 address only. HTTPS over IPv6 fails with "Couldn't connect".

```mermaid
flowchart LR
  R["Routers / curl scripts"] -->|"HTTPS /update"| P["nginx-proxy<br/>(IPv4 only)"]
  P --> G["ddns (Go/Echo)<br/>admin UI + update API"]
  G -->|nsupdate| B["BIND 9<br/>(same container)"]
  G -->|writes| DB[("SQLite ddns.db")]
  M["application<br/>(TS middleware)"] -->|"reads every minute"| DB
  M -->|"GET per host every minute,<br/>set_records / change_ttl"| H["Hetzner Cloud DNS<br/>zone ma-it.net"]
  B -.->|"internal zones, resolver"| I["internal clients / VPN"]
  W["Internet resolvers"] --> H
```

### 1.2 Weaknesses of the current system

| Area | Finding | Impact |
|---|---|---|
| IPv6 | Only **one** `ip` field per host; the middleware syncs `A` only | No dual-stack; an IPv6 update overwrites the IPv4 in the database |
| Admin access | Only an htpasswd string in `DDNS_ADMIN_LOGIN` (Basic Auth), no logout, no users, roles or audit log. The auth state is a field on the shared handler, not bound to the request. | No real permission model; concurrent requests can overwrite each other's auth state |
| Update credentials | Passwords stored in **plain text**, generated with `Math.random()` | A database leak compromises every host |
| CSRF | Hosts and CNAMEs are deleted via **GET** without CSRF protection | A crafted link can delete entries |
| Update protocol | Responds `good` without the IP, no `nochg`, errors as HTTP 400 | Every report writes DNS and the log, even without a change |
| Client IP | Picks the first public address from `X-Real-IP`/`X-Forwarded-For`, no trusted-proxy concept; private IPv6 ranges (ULA) are not detected | Spoofable and error-prone |
| Middleware | Polling: 1 API call per host per minute (≈ 4,300 calls/day for 3 hosts), compares only the first record, `A` only. The lock is released right after the cron job is scheduled (`finally`). | Needless API load, changes arrive up to 60 s late, no IPv6 |
| UI | Bootstrap 4 + jQuery 3.4 (2019), errors via `alert()`, no inline validation | Outdated, not mobile-friendly |
| Quality | Tests only for the IP parser. The database is never compacted (5.3 MB for 40 log entries) | Changes are risky |

---

## 2. Goals and non-goals

**Goals**

1. Fully replace `ddns` **and** `application` with one TypeScript application (one container).
2. **Dual-stack:** A and AAAA per host, updatable independently.
3. **Real user management:** login, sessions, roles, audit log, optional 2FA.
4. **Modern web UI** with htmx 4, server-rendered, no SPA build.
5. **Event-driven:** every actual change immediately triggers the Hetzner sync and configurable **webhooks**. Polling remains only as an infrequent drift check.
6. **Compatibility:** existing update URLs and credentials keep working without touching routers or scripts.
7. **Test coverage:** ≥ 90 % overall, 100 % for the domain core, enforced in CI.
8. Runs behind the existing nginx-proxy including Let's Encrypt.

**Non-goals (for now)**

- Running our own authoritative name server; Hetzner stays authoritative.
- Managing the internal BIND zones (`*.ma-it.lan`). BIND stays, but in its own container.
- Self-registration or multi-tenancy.
- Arbitrary record types (MX, TXT, …). The provider model allows adding them later.

---

## 3. Architecture

### 3.1 Target picture

```mermaid
flowchart LR
  R["Routers / curl scripts"] -->|"HTTPS /nic/update<br/>IPv4 + IPv6"| P["nginx-proxy<br/>(IPv4 + IPv6)"]
  A["Admins / users<br/>browser with htmx 4"] --> P
  P --> API
  P --> UI
  subgraph APP["ddns-manager (TypeScript, 1 container)"]
    direction TB
    API["Update API (DynDNS2)"] --> SVC["Application services"]
    UI["Admin UI (server-rendered HTML + htmx)"] --> SVC
    SVC -->|"single transaction"| DB[("SQLite (WAL)<br/>hosts · logs · outbox")]
    DISP["Outbox dispatcher"] --> DB
    REC["Reconciler (hourly)"] --> DB
  end
  DISP -->|"immediately on change"| H["Hetzner Cloud DNS"]
  DISP -->|"signed webhooks"| WH["Webhook receivers<br/>(e.g. n8n, ntfy, Zabbix)"]
  REC -->|"drift check"| H
  BIND["BIND 9 (own container)<br/>internal zones, resolver"]
```

### 3.2 Technology stack

| Area | Choice | Rationale |
|---|---|---|
| Runtime | **Node.js 26 LTS** (development works from Node.js 24) | Already in use on srv5 (`node:lts` = v26) |
| Language | **TypeScript 7** (native compiler), `strict`, ESM | Type safety across all layers |
| HTTP | **Hono 5** + `@hono/node-server` 2 | Small, TypeScript-first; `app.request()` enables HTTP tests without a network |
| Views | Escaping `html` template tag (server-side) | No build step; every interpolation is escaped unless marked safe (XSS protection) |
| Frontend | **htmx 4.0.x**, self-hosted and pinned (currently 4.0.2) | Interactivity without an SPA framework; no jQuery/Bootstrap |
| Database | **SQLite** (WAL) via the built-in **`node:sqlite`**, plain SQL, own migration runner | Fits the data volume, no extra database server, no native add-on (works with `npm ci --ignore-scripts` and on Alpine), versioned migrations with checksums |
| Validation | **Zod 4** | One schema for env, forms and API parameters |
| Password hashing | **Argon2id** from the built-in `node:crypto` | Current standard (OWASP), no native add-on |
| Logging | **pino** (JSON to stdout) | Structured, with redaction for secrets |
| Tests | **Vitest 5** + `@vitest/coverage-v8`, injected `fetch`, `fast-check`, Playwright with axe (smoke) | Fast, ESM-native, coverage gates |
| Lint/format | **Biome 2** (TypeScript/JSON only) | One tool for linting and formatting |
| CI/CD | **GitHub Actions**, images on GHCR, Dependabot | Automated quality checks and updates |

Everything in the repository is in English: code, identifiers, commit messages, documentation and UI texts. UI strings live in one place so that translations (e.g. German) can be added later.

### 3.3 Layers and directory layout

Hexagonal architecture: the domain core does **no I/O**. Services are written against interfaces (ports), and the infrastructure implements them. Clock, randomness and `fetch` are injected, so every test is deterministic.

```
ddns-manager/
├─ src/
│  ├─ domain/              # pure logic, no I/O
│  │  ├─ ip.ts             # parse, normalize (RFC 5952), classify v4/v6
│  │  ├─ hostname.ts       # FQDN/label validation (RFC 1123), IDN/punycode
│  │  ├─ dyndns.ts         # DynDNS2 parameters and response codes
│  │  ├─ records.ts        # desired A/AAAA/CNAME state per host
│  │  └─ events.ts         # event types and payloads
│  ├─ application/         # use cases
│  │  ├─ ports.ts          # repository, provider, clock and sender interfaces
│  │  ├─ update-service.ts
│  │  ├─ host-service.ts
│  │  ├─ auth-service.ts
│  │  ├─ webhook-service.ts
│  │  └─ dns-sync.ts       # reconcile and compare with the provider
│  ├─ infrastructure/
│  │  ├─ db/               # database wrapper, migrations, repositories, maintenance
│  │  ├─ dns/              # Hetzner Cloud and dry-run providers
│  │  ├─ webhooks/         # signing (Standard Webhooks), HTTP sender
│  │  └─ crypto/           # Argon2id, token generator, AES-256-GCM
│  ├─ web/
│  │  ├─ app.ts            # Hono app without listen(), hence testable
│  │  ├─ session.ts        # sessions, CSRF; client-ip.ts: real IP behind the proxy
│  │  ├─ routes/           # update, auth, manage (UI pages), …
│  │  └─ views/            # html template tag, layout, pages, components
│  ├─ worker/              # outbox dispatcher, reconciler, log retention
│  ├─ cli/                 # user:create, import-legacy, …
│  ├─ config.ts            # Zod schema for environment variables
│  └─ main.ts              # composition root
├─ public/                 # CSS, icons, htmx (pinned), app.js
├─ test/                   # fixtures, helpers, E2E (Playwright)
├─ docs/
├─ Dockerfile
└─ .github/workflows/
```

Unit tests live as `*.test.ts` right next to the module under test.

### 3.4 Event pipeline and webhooks

Instead of asking Hetzner about every host once a minute, **every actual change** emits an event:

1. **Transactional outbox:** every state change (update request with a new IP, edit in the admin UI, deletion, CNAME change) writes an event into the `outbox_events` table **within the same database transaction**. No event is lost, even on a crash.
2. **Dispatcher:** an in-process worker handles new events immediately (via an internal signal, plus a periodic fallback):
   - **DNS sync:** the host's desired state is pushed to the provider (Hetzner) idempotently.
   - **Webhooks:** delivery to every active endpoint subscribed to the event type.
3. **No change, no event:** if the IP is unchanged (`nochg`), there is no Hetzner call and no webhook.
4. **Retries:** exponential backoff (10 s, 30 s, 2 min, 10 min, 1 h, then every 6 h for up to 24 h). `Retry-After` on HTTP 429 is honored. The sync status per host is visible in the UI (in sync / pending / failed), together with a "Sync now" button.
5. **Reconciler (safety net):** hourly (configurable) and at startup, the database is compared with Hetzner. This needs **one** list call per zone instead of one call per host. Differences are corrected; differences in records that were recorded as in sync are reported as `dns.drift_detected`.
6. **Only own records:** the sync only touches record sets the application manages (those the database wants plus those `sync_state` remembers from earlier). Foreign records in the same zone are never changed.

```mermaid
sequenceDiagram
  autonumber
  participant C as Client (router/curl)
  participant API as Update API
  participant DB as SQLite
  participant D as Dispatcher
  participant H as Hetzner Cloud DNS
  participant W as Webhook receiver
  C->>API: GET /nic/update?hostname=home.dyndns.ma-it.net
  API->>DB: Verify host and credential (Argon2id)
  alt IP unchanged
    API->>DB: Log entry (nochg)
    API-->>C: 200 "nochg 203.0.113.7"
  else IP changed
    API->>DB: Transaction: host + log + outbox event
    API-->>C: 200 "good 203.0.113.7"
    D->>DB: Fetch event
    D->>H: set_records (A/AAAA), change_ttl if needed
    D->>W: POST host.ip_changed (signed)
    D->>DB: Mark event done or schedule retry
  end
```

**Design decision:** the client receives `good` as soon as the change is persisted, not after the Hetzner call. Delivery is guaranteed by the outbox, and routers do not wait on an external API. Hetzner errors are visible in the UI and via `sync.failed` webhooks.

**Event types**

| Event | Trigger | Payload (excerpt) |
|---|---|---|
| `host.ip_changed` | Update API with a new IPv4/IPv6 | `fqdn`, `ipv4.old/new`, `ipv6.old/new`, `ttl`, `source`, `callerIp` |
| `host.created` / `host.updated` / `host.deleted` | Admin UI | `fqdn`, changed fields (without secrets), `actor` |
| `cname.created` / `cname.deleted` | Admin UI | `fqdn`, `target` |
| `domain.updated` | Admin UI (provider, default TTL, wildcards) | `fqdn`, changed fields, `actor` |
| `sync.failed` | Provider error after retries | `fqdn`, `recordType`, `provider`, `error`, `attempts` |
| `dns.drift_detected` | Reconciler | `fqdn`, `recordType`, `expected`, `expectedTtl`, `actual`, `actualTtl` |
| `webhook.test` | "Send test" button | – |

Example payload:

```json
{
  "id": "evt_01JFQ7Z3K2M8X4N6P9R1S5T7V0",
  "type": "host.ip_changed",
  "occurredAt": "2026-12-18T09:15:02.118Z",
  "data": {
    "fqdn": "home.dyndns.ma-it.net",
    "ttl": 60,
    "ipv4": { "old": "198.51.100.23", "new": "203.0.113.7" },
    "ipv6": { "old": null, "new": "2001:db8:1234::1" },
    "source": "update-api",
    "userAgent": "curl/8.14.1"
  }
}
```

**Webhook security**

- Signed according to the **Standard Webhooks** specification: headers `webhook-id`, `webhook-timestamp` and `webhook-signature` (`v1,<base64(HMAC-SHA256)>` over `id.timestamp.body`). Receivers can use existing libraries and protect themselves against replays.
- One secret per endpoint, stored encrypted in the database (AES-256-GCM, key derived from `DDNS_APP_SECRET` with HKDF).
- 10 s timeout; HTTPS only, plain HTTP only for explicitly allowed internal targets; redirects are not followed.
- **SSRF protection:** private, loopback and link-local targets are blocked unless allowlisted in `DDNS_WEBHOOK_ALLOWED_TARGETS` (e.g. an internal n8n instance). Every resolved address is checked when the connection is made, which also stops DNS rebinding.
- Delivery log with status, HTTP code, duration and a truncated response; "Send test" and "Redeliver" buttons.

This makes the old middleware obsolete. Its logic (Hetzner rrset API, name mapping) moves into the `HetznerCloudProvider`. If desired, it could be kept temporarily as a webhook receiver. That is not recommended, because it means a second component with its own token and its own failure behavior.

### 3.5 DNS provider abstraction

```ts
interface DnsProvider {
  upsert(rrset: DesiredRecordSet): Promise<void>; // A, AAAA or CNAME incl. TTL
  remove(zone: string, name: string, type: RecordType): Promise<void>;
  list(zone: string): Promise<RecordSet[]>;      // for the reconciler
}
```

- **`HetznerCloudProvider`** (primary): Hetzner Cloud API `https://api.hetzner.cloud/v1/zones/{zone}/rrsets/…`. The endpoints the current middleware uses in production (`GET rrset`, `actions/set_records`, `actions/change_ttl`, `actions/add_records`) are proven in practice. `DELETE` and listing rrsets for the reconciler are added.
- **Explicit name mapping per domain** instead of a heuristic: the domain `dyndns.ma-it.net` is configured with provider `hetzner` and zone `ma-it.net`, which yields the rr name `home.dyndns` for host `home`. The current "strip the first label" logic goes away.
- **Wildcards:** if a domain allows wildcards, every host and CNAME of it also gets `*.<name>` with the same values.
- **`DryRunProvider`:** logs planned changes without writing them. Used for shadow operation during the migration and in tests.
- **`Rfc2136Provider`** (optional, later): dynamic updates with TSIG to our own BIND, in case the zone is needed there again.

### 3.6 IPv6 / dual-stack

- Every host has **separate** `ipv4` and `ipv6` fields, each with its own timestamp. Per host, you can choose which address families are active; disabling one removes its record and ignores updates for it.
- **Update parameters** (all optional, compatible with common clients):
  - `myip`: IPv4, IPv6, or both comma-separated (`myip=203.0.113.7,2001:db8::1`, as used by ddclient/inadyn)
  - `myipv6` / `ipv6` / `ip6` and `myipv4` / `ipv4`
  - no parameter: the address of the connection (IPv4 or IPv6 caller)
- **Only the families sent are updated.** An IPv4-only update does not delete the AAAA record. Dual-stack with curl then works without parameters, using two calls:

  ```bash
  curl -4 -fsS -u "$DDNS_USER:$DDNS_SECRET" "https://dyndns.ma-it.net/nic/update?hostname=home.dyndns.ma-it.net"
  curl -6 -fsS -u "$DDNS_USER:$DDNS_SECRET" "https://dyndns.ma-it.net/nic/update?hostname=home.dyndns.ma-it.net"
  ```

- **Validation:** private and reserved addresses are rejected by default (RFC 1918, CGNAT `100.64.0.0/10`, loopback, link-local, ULA `fc00::/7`, documentation ranges). This can be allowed per host for internal targets. IPv6 is normalized per RFC 5952; IPv4-mapped IPv6 (`::ffff:203.0.113.7`) is treated as IPv4.
- **Infrastructure prerequisite:** for IPv6 clients to reach the service with their real address, `proxy-web` must also listen on IPv6 and pass on the real client address. That requires IPv6 in the Docker daemon or the `proxy` network, or a port binding without the userland proxy; otherwise nginx only sees the gateway address. This is part of milestone M8.
- **Possible later:** IPv6 prefix plus interface ID (FRITZ!Box `<ip6lanprefix>`) for devices behind the router.

### 3.7 Update API (DynDNS2-compatible)

| Route | Note |
|---|---|
| `GET /update`, `/nic/update`, `/v2/update`, `/v3/update` | Same as the Go original; existing clients keep working |
| `GET /ping` | Legacy health check (JSON `{"message":"OK"}`) |
| `GET /healthz`, `/readyz` | Liveness and readiness (incl. database check) |

- **Authentication:** HTTP Basic (update user and secret per host); a request without credentials gets a `401` with `WWW-Authenticate`, because some clients only send credentials after that challenge. Optionally (`DDNS_ALLOW_QUERY_CREDENTIALS`), `username`/`password` query parameters as a fallback for clients without Basic Auth.
- **`hostname`:** FQDN; several are allowed, comma-separated (max. 20). Each one must belong to the authenticated credential.
- **Responses** (`text/plain`):

| Code | HTTP | Meaning |
|---|---|---|
| `good <ip>` | 200 | Updated |
| `nochg <ip>` | 200 | Unchanged (no DNS call, no event) |
| `badauth` | 401 | Wrong credentials |
| `notfqdn` | 200 | `hostname` missing or not an FQDN |
| `nohost` | 200 | Host does not belong to the user or does not exist |
| `numhost` | 200 | Too many hosts in one request |
| `abuse` | 429 | Rate limit exceeded |
| `badrequest` | 400 | Invalid or disallowed IP (e.g. a private address), as in the Go original |
| `911` | 500 | Internal error |

`dnserr` does not occur in normal operation: the DNS sync runs asynchronously through the outbox, so provider errors never reach the client.

- **Compatibility mode:** with `DDNS_UPDATE_RESPONSE_STYLE=legacy`, the server responds exactly like the Go original (`good` without the IP, errors as HTTP 400). This protects scripts that check for the exact text. Like the original, legacy mode also skips invalid addresses (e.g. an unreplaced router placeholder such as `<ipaddr>`) and falls back to the caller's address instead of answering `badrequest`.
- **Rate limits:** 30 requests per host and minute; after 10 failed logins within 15 minutes an address (IPv6: its /64) is answered with `abuse` until the window ends (`Retry-After`). After 30 failed logins for one username, only addresses that already logged in successfully for it are accepted. Blocks are logged once per window.

### 3.8 Users, roles and authentication

- **Login form** (username or email plus password), hashed with Argon2id.
- **Sessions:** server-side in SQLite (revocable, only the SHA-256 of the token is stored), cookie `__Host-session` (`HttpOnly`, `Secure`, `SameSite=Lax`; `ddns_session` without `Secure` for plain-HTTP development), new session ID on login, 30 min idle timeout, 12 h absolute timeout (configurable). The profile page lists active sessions and lets you end them.
- **Passwords:** at least 12 characters, at most 256, not the username (NIST SP 800-63B, no composition rules).
- **Roles:**
  - `admin`: everything, including users, domains, webhooks and settings
  - `user`: view and edit only their own hosts, regenerate their secrets
- **2FA (optional):** TOTP (RFC 6238) with recovery codes.
- **Bootstrap:** on first start without users, either via CLI (`node dist/cli/main.js user:create <name> --admin`) or once via `DDNS_INITIAL_ADMIN_USERNAME` and `DDNS_INITIAL_ADMIN_PASSWORD_FILE`. The password must be changed on first login.
- **Brute-force protection:** rate limit per IP (IPv6 per /64) and per account (10 failures in 15 min each); addresses that signed in to the account before are exempt from the account limit, so attackers cannot lock the owner out. Uniform error message, the same hashing work for unknown users, form bodies limited to 16 KB.
- **CSRF:** synchronizer token per session. htmx requests send it via `<body hx-headers:inherited='{"X-CSRF-Token":"…"}'>` (htmx 4 requires the explicit `:inherited`), classic forms as a hidden field. The server checks it on every non-GET request, plus `Origin`/`Sec-Fetch-Site` (at least one must be present and name our origin; this also protects the login form, which has no session yet).
- **Audit log:** every admin action with actor, timestamp, object and a before/after diff (without secrets).

**Update credentials per host**

- Generated server-side with `crypto.randomBytes` (≥ 128 bits, 32 base62 characters), stored as an Argon2id hash.
- The secret is shown only **once** (after creation or "Regenerate"), together with ready-to-use configuration snippets for curl, FRITZ!Box, ddclient and inadyn.
- **Migration:** the existing plain-text passwords are hashed during import. Existing clients keep working unchanged.

### 3.9 Web UI with htmx 4

**Principles**

- Server-rendered (an escaping `html` template tag instead of JSX, so there is no build step) with **progressive enhancement**: forms are regular `<form method="post">` elements, and `hx-boost:inherited` on `<body>` turns them into partial requests. Everything keeps working without JavaScript.
- **htmx 4 specifics that shape the design:**
  - **Explicit inheritance:** `hx-boost`, `hx-target` and `hx-headers` need `:inherited`, otherwise they do not apply to child elements.
  - **Error responses are swapped by default:** validation errors come back as HTTP 422 with the form partial and appear right at the field. The target can be set per status via `hx-status:422`.
  - **History re-fetches instead of using localStorage snapshots:** every URL pushed to history returns a full page. The server distinguishes via the `HX-Request-Type` header (`partial`/`full`) and sets `Vary: HX-Request`.
  - **`<hx-partial>`** to update several areas with one response (e.g. table row + toast + counter).
  - **`outerMorph`** to update rows without losing focus.
  - **Deletion:** a POST form with confirmation (`hx-confirm`) and the CSRF token instead of GET links; it also works without JavaScript.
  - **Optional live updates** via the SSE extension (`hx-sse`): incoming updates and sync status appear on the dashboard without a reload.
- **Strict CSP:** no inline scripts, no `hx-on`, no `js:` expressions, which makes `script-src 'self'` possible. Configuration via meta tag; htmx's injected indicator styles are turned off with `includeIndicatorCSS:false` and defined in our stylesheet instead.

**Pages**

| Page | Content |
|---|---|
| Dashboard | Key figures, recent updates, hosts with sync errors or drift |
| Hosts | List with search/filter, A/AAAA badges, last change, sync status |
| Host detail | Records, update log, sync history, config snippets, regenerate secret |
| Host form | Create/edit with inline validation |
| CNAMEs | List, create, delete |
| Domains | FQDN, provider, zone, default TTL, wildcard |
| Update log | Filter by host, status, time range; pagination or load more |
| Webhooks | Endpoints, event filters, send test, delivery log |
| Users (admin) | Create, role, disable, reset password |
| Audit log (admin) | All admin actions |
| Profile | Password, 2FA, active sessions |
| Settings (admin) | Log retention, reconciler interval, rate limits |

**Design:** a small custom design system based on CSS custom properties, with light and dark themes (automatic via `prefers-color-scheme`, switchable), responsive down to phone width and accessible per WCAG 2.2 AA (contrast, keyboard navigation, visible focus, `aria-live` for notifications). System fonts, icons as an SVG sprite (e.g. Lucide, ISC license). No CSS framework needed.

### 3.10 Data model

```mermaid
erDiagram
  users ||--o{ sessions : has
  users ||--o{ hosts : owns
  users ||--o{ audit_log : causes
  domains ||--o{ hosts : contains
  domains ||--o{ cnames : contains
  hosts ||--o{ cnames : "is target of"
  hosts ||--o{ update_log : records
  hosts ||--o{ sync_state : "sync status"
  webhooks ||--o{ webhook_deliveries : receives
  outbox_events ||--o{ webhook_deliveries : produces
```

| Table | Key columns |
|---|---|
| `users` | `id`, `username` (unique), `email`, `password_hash`, `role` (`admin`/`user`), `totp_secret_enc`, `must_change_password`, `disabled_at`, `last_login_at` |
| `sessions` | `id_hash`, `user_id`, `csrf_token`, `created_at`, `last_seen_at`, `expires_at`, `ip`, `user_agent` |
| `domains` | `id`, `fqdn` (unique), `provider` (`hetzner`/`dry-run`/…), `zone`, `default_ttl`, `allow_wildcard` |
| `hosts` | `id`, `domain_id`, `hostname` (unique per domain), `ipv4`, `ipv4_updated_at`, `ipv6`, `ipv6_updated_at`, `ipv4_enabled`, `ipv6_enabled`, `allow_private_ips`, `ttl`, `update_username` (unique), `update_secret_hash`, `owner_user_id`, `description`, `enabled` |
| `cnames` | `id`, `domain_id`, `hostname`, `target_host_id`, `ttl` |
| `update_log` | `id`, `host_id`, `at`, `result` (`good`/`nochg`/`badauth`/…), `message`, `sent_ipv4`, `sent_ipv6`, `caller_ip`, `user_agent` |
| `sync_state` | key `provider` + `record_name` + `record_type` (covers wildcard and CNAME records), `zone`, `desired_value`, `synced_value`, `status`, `last_error`, `synced_at` |
| `outbox_events` | `seq` (processing order), `id` (ULID), `type`, `payload` (JSON), `created_at`, `processed_at`, `attempts`, `next_attempt_at`, `last_error` |
| `webhooks` | `id`, `name`, `url`, `secret_enc`, `event_types` (JSON), `active` |
| `webhook_deliveries` | `id`, `webhook_id`, `event_id`, `attempt`, `status`, `http_status`, `duration_ms`, `response_excerpt`, `at` |
| `audit_log` | `id`, `user_id`, `username` (kept after the user is deleted), `action`, `entity`, `entity_id`, `diff` (JSON), `at`, `ip` |
| `settings` | `key`, `value` |

All timestamps are UTC (ISO 8601). Log retention (previously `DDNS_CLEAR_LOG_INTERVAL`, currently 90 days) runs as a job followed by `PRAGMA incremental_vacuum`, so the database does not grow without bound.

### 3.11 Configuration

Domains, webhooks and users are managed in the UI (database). Environment variables only carry operational parameters. They are validated with Zod at startup (fail fast). Every `DDNS_*` variable can alternatively be read from a Docker secret using the `_FILE` suffix; other `*_FILE` variables in the environment (e.g. `SSL_CERT_FILE`) are ignored.

| Variable | Example | Purpose |
|---|---|---|
| `DDNS_BASE_URL` | `https://dyndns.ma-it.net` | Links, config snippets, cookie scope |
| `DDNS_DATABASE_PATH` | `data/ddns-manager.db` | SQLite file (in the image: `/data/ddns-manager.db`) |
| `DDNS_APP_SECRET_FILE` | `/run/secrets/app_secret` | Key for AES-GCM (webhook/TOTP secrets) |
| `DDNS_HETZNER_API_TOKEN_FILE` | `/run/secrets/hetzner_token` | Hetzner Cloud API token |
| `DDNS_PROVIDER_MODE` | `live` \| `dry-run` | Shadow operation during migration |
| `DDNS_TRUSTED_PROXIES` | `172.16.0.0/12` | `X-Forwarded-For` is only honored from these peers |
| `DDNS_WEBHOOK_ALLOWED_TARGETS` | `172.20.0.0/16` | Webhook targets that may be private or use plain HTTP |
| `DDNS_RECONCILE_INTERVAL` | `1h` | Drift check |
| `DDNS_LOG_RETENTION_DAYS` | `90` | Replaces `DDNS_CLEAR_LOG_INTERVAL` |
| `DDNS_BACKUP_DIR` | `data/backups` | Target of the daily backups |
| `DDNS_BACKUP_KEEP` | `7` | Number of backups to keep; `0` disables backups |
| `DDNS_UPDATE_RESPONSE_STYLE` | `dyndns2` \| `legacy` | Response format of the update API |
| `DDNS_SESSION_IDLE_TIMEOUT` | `30m` | Session timeout |
| `DDNS_SESSION_MAX_AGE` | `12h` | Absolute session lifetime |
| `DDNS_LOG_LEVEL` | `info` | pino log level |
| `DDNS_INITIAL_ADMIN_USERNAME` / `…_PASSWORD_FILE` | – | Only effective while no users exist |

### 3.12 Security (summary)

- **Client IP** is taken from `X-Forwarded-For` only if the direct peer is within `DDNS_TRUSTED_PROXIES` (evaluated from the right, first untrusted entry).
- **Security headers:** CSP (`default-src 'self'`, `frame-ancestors 'none'`), `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`. HSTS is set by the proxy.
- **Secrets** are never logged (pino redaction for `authorization`, `password`, `secret`, `token`); comparisons are constant-time.
- **Container:** non-root, read-only root file system, only `/data` writable, health check, memory limit as today.
- **Dependencies:** lockfile, Dependabot, `npm audit` in CI, htmx self-hosted at a pinned version.
- **Backups:** daily `VACUUM INTO` into a backup directory, configurable rotation.

### 3.13 Testing strategy

The goal "fully tested" is made measurable through coverage gates in CI and backed by tests on every level:

| Level | Tools | Scope | Target |
|---|---|---|---|
| Domain core | Vitest, table-driven, `fast-check` (property-based) | IP parsing/classification incl. edge cases (IPv4-mapped, zone IDs, prefixes), hostname rules, DynDNS parameters, response codes, change detection | **100 %** |
| Services | Vitest, in-memory SQLite, fakes for clock/provider/sender | Update flow, outbox, retries/backoff, reconciler, auth, role checks | ≥ 95 % |
| Adapters | Injected `fetch` with scripted responses; local HTTP/HTTPS servers (no outside network) | Hetzner client: 200/401/404/409/422/429/5xx, timeouts, `Retry-After`; webhook sender (TLS, SSRF blocks, timeouts) and signing (example vector of the Standard Webhooks spec) | ≥ 90 % |
| HTTP/routes | Hono `app.request()` | Auth, CSRF, status codes, headers (CSP, `Vary`), partial vs. full page, DynDNS responses in both response styles | ≥ 90 % |
| Views | Render templates, check the HTML | Escaping (XSS), ARIA attributes, htmx attributes (e.g. missing `:inherited`) | ≥ 90 % |
| Migration | Synthetic Go database as fixture | Import, password hashing, v4/v6 split, idempotency | 100 % |
| Compatibility | Golden tests | Real request formats from curl, FRITZ!Box, ddclient, inadyn, OpenWRT | all green |
| E2E smoke | Playwright against the Docker image in CI | Log in → create host → update via curl → status in UI | few, stable tests |
| Optional | Stryker (mutation testing) | Domain core | Mutation score ≥ 80 % |

**Principles:** tests are deterministic (injected clock and randomness, no real network), and every test gets its own in-memory database with all migrations applied. Every bug found is first reproduced as a failing test.

**CI gate** (every push and PR): `biome check` → `tsc --noEmit` → `vitest run --coverage` (≥ 90 % overall for lines/branches/functions/statements, 100 % for `src/domain/**`) → build → Docker build → E2E smoke. A red pipeline blocks the merge.
