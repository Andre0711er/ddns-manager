# ddns-manager – Security review (OWASP ASVS 4.0.3, level 2)

Review of milestone M9 against the chapters of the [OWASP Application Security Verification Standard](https://owasp.org/www-project-application-security-verification-standard/) that apply to a small self-hosted web application with an HTTP API. Each row names the requirement area, how ddns-manager meets it and where in the code. **Gaps** are listed at the end with their decision.

Status: ✅ met · ⚠️ partly met or accepted deviation · ➖ not applicable

## V1 Architecture

| Area | Status | How |
|---|---|---|
| Layers and trust boundaries | ✅ | Domain, application services and infrastructure are separate (`src/domain`, `src/application`, `src/infrastructure`). Authorization lives in the services (`Actor`), not in the routes, so every entry point (UI, CLI) goes through it. |
| Secrets outside the code | ✅ | `DDNS_*_FILE` variables for Docker secrets (`src/config.ts`); setting a variable and its `_FILE` twin is an error. |

## V2 Authentication

| Area | Status | How |
|---|---|---|
| 2.1 Password rules | ✅ | 12 to 256 characters (counted as Unicode code points), any characters allowed, not the username, not trivially repetitive (`passwordProblem` in `src/domain/users.ts`). No composition rules, no forced expiry. |
| 2.1.7 Breached passwords | ⚠️ | Not checked against a breach list, see gaps. |
| 2.2.1 Anti-automation | ✅ | Failed logins limited per address (IPv6 per /64) and per account; addresses that signed in before stay allowed, so an attacker cannot lock the owner out (`AuthService`, `UpdateService`). **New in M9:** only a few password checks run at the same time (`VerificationGate`): one per address for the web login, four per address for the update API (several hosts behind one NAT), eight overall. Further attempts are refused at once instead of queueing behind Argon2id; the update API answers `911` with `Retry-After`, because DynDNS2 clients stop for good after `abuse`. |
| 2.2.1 Same answer for unknown users | ✅ | Unknown usernames get a dummy Argon2id check and the same message (`verifyDummy`). |
| 2.4 Credential storage | ✅ | Argon2id, 19 MiB, t=2, p=1 (OWASP recommendation); parameters read from stored hashes are bounded (`src/infrastructure/crypto/password.ts`). Update secrets are hashed the same way, including the ones imported from the legacy system; the update API checks only the hash. **New in M10:** with `DDNS_APP_SECRET`, a copy of each update secret is also stored encrypted, see the gaps below. |
| 2.5 Recovery | ✅ | No self-service reset. Administrators reset passwords; `user:reset-password` on the command line. Temporary passwords must be changed at the next sign-in. |
| 2.8 Second factor (TOTP) | ✅ | **New in M9b:** optional per user. RFC 6238 (SHA-1, 6 digits, 30 s, one period of drift), 160-bit secrets stored encrypted (AES-256-GCM with the app secret), each code works once (`totp_last_step`). The second step needs a challenge from the password step (5 minutes, 5 wrong codes); wrong codes count towards the account limit, with the same exemption for addresses the owner signed in from before as the password step (`src/application/two-factor-service.ts`, `src/infrastructure/crypto/totp.ts`). |
| 2.5.6/2.6.2/2.8 Recovery | ✅ | Ten recovery codes, shown once, each usable once, stored as HMAC-SHA-256 under a key derived from the app secret, so a leaked database alone does not give them away. Turning it on, turning it off and new recovery codes all need the password (limited like codes, one check at a time), so a stolen session cannot lock the owner out or remove the second factor. An administrator can reset it for another user who lost their device; `user:reset-2fa` on the command line for a locked-out administrator. Setting it up ends the user's other sessions. |

## V3 Session management

| Area | Status | How |
|---|---|---|
| 3.2 Session tokens | ✅ | 256-bit random tokens; only the SHA-256 hash is stored (`src/infrastructure/crypto/tokens.ts`). A new session on every sign-in, an existing one is ended (session fixation). |
| 3.3 Timeouts and logout | ✅ | 30 minutes idle, 12 hours absolute (configurable); sign-out deletes the session server-side. Changing the password ends the user's other sessions; disabling a user or resetting their password ends all of them. |
| 3.3.4 Active sessions | ✅ | Profile page lists the user's sessions and ends them individually. |
| 3.4 Cookie attributes | ✅ | `HttpOnly`, `SameSite=Lax`, `Path=/`; behind HTTPS also `Secure` and the `__Host-` prefix (`src/web/session.ts`). |
| 3.5 CSRF | ✅ | Every state-changing request needs a same-origin `Origin`/`Sec-Fetch-Site` and the session's CSRF token (form field or `X-CSRF-Token` header from htmx). Deletions are POST forms, never GET. |
| 3.7.1 Re-authentication | ✅ | Changing the password needs the current one (limited per account, one check at a time). |

## V4 Access control

| Area | Status | How |
|---|---|---|
| 4.1 Deny by default | ✅ | Every service method takes an `Actor`; admin-only methods call `requireAdmin`. Users see and change only their own hosts; other hosts answer 404, so their existence is not revealed. |
| 4.2 Object references | ✅ | Ids from the URL are always resolved through the service with the actor's rights, covered by route tests per role. |
| 4.3 Admin protection | ✅ | The last active administrator cannot be demoted, disabled or deleted; nobody can demote, disable or delete themselves. |

## V5 Validation, sanitization and encoding

| Area | Status | How |
|---|---|---|
| 5.1 Input validation | ✅ | Configuration through Zod; host names, addresses, TTLs and usernames through domain functions with property-based tests. Form bodies are limited to 16 KB. |
| 5.2/5.3 Output encoding | ✅ | All HTML is built with the `html` tagged template, which escapes every value unless it is marked safe (`src/web/views/html.ts`). No `innerHTML` in scripts. |
| 5.3.4 SQL | ✅ | Only parameterized statements (`node:sqlite`); the one inlined list (`host_id IN (…)`) consists of integers. |
| 5.2.6 SSRF | ✅ | Webhook targets must be HTTPS to public addresses unless allowed by `DDNS_WEBHOOK_ALLOWED_TARGETS`; the address is checked when the connection is made, so DNS rebinding cannot slip a private address in (`src/infrastructure/webhooks/http-sender.ts`). Redirects are not followed. |

## V7 Errors and logging

| Area | Status | How |
|---|---|---|
| 7.1 No secrets in logs | ✅ | pino redacts `password`, `secret`, `token` and similar fields; webhook URLs appear only as origins in logs and the audit log. |
| 7.2 Security events | ✅ | Audit log for every administrative change, sign-ins, password changes and session ends, with the acting user's name kept after the user is deleted. Failed and rate-limited logins are logged. |
| 7.4 Error handling | ✅ | Unhandled errors give a generic 500 answer; details go to the log only. |

## V8 Data protection

| Area | Status | How |
|---|---|---|
| 8.1 Caching | ✅ | Every rendered page and every update answer is `Cache-Control: no-store`. |
| 8.2/8.3 Secrets in the browser | ✅ | Secrets (update secrets, webhook secrets, temporary passwords) are shown on pages answered to a POST, with `Cache-Control: no-store`, and kept out of the history (`HX-Push-Url: false`). A stored update secret is shown again only after the signed-in user confirms their own password (one check at a time, 10 wrong passwords per 15 minutes), and each showing is audited (`host.secret_shown`). Credentials in the update URL are off by default (`DDNS_ALLOW_QUERY_CREDENTIALS`). |
| 8.3 Encryption at rest | ✅ | Webhook signing secrets, TOTP secrets and the copies of update secrets are encrypted with AES-256-GCM using the app secret, each bound to its purpose (additional authenticated data). |

## V9 Communication

| Area | Status | How |
|---|---|---|
| 9.1 TLS | ✅ | TLS ends at nginx-proxy with Let's Encrypt; HSTS (`max-age=31536000`) is set by the proxy (checked on srv5). Webhooks go out over HTTPS only (unless allowed). |

## V12/V13 Files and API

| Area | Status | How |
|---|---|---|
| 12 File upload | ➖ | No uploads. |
| 13.1 API | ✅ | The DynDNS2 update API uses `GET` as clients expect, but needs credentials and changes only the authenticated host. **New in M9:** abuse tests for floods, oversized and malformed input (`src/web/routes/update-abuse.test.ts`). |
| 13.1 Request limits | ✅ | **New in M9:** headers at most 16 KB, headers within 20 s, whole request within 30 s (slow clients are cut off), form bodies at most 16 KB (`src/server.ts`). Idle keep-alive connections stay open 65 s, longer than nginx keeps its upstream connections, so nginx never reuses a closed one. |

## V14 Configuration

| Area | Status | How |
|---|---|---|
| 14.2 Dependencies | ✅ | Exact versions, `npm ci --ignore-scripts`, six runtime dependencies (`uqr` for QR codes since M9b, no dependencies of its own). **New in M9:** `npm audit` for runtime dependencies in CI, Dependabot for npm, the base image and the CI actions. htmx is self-hosted with SRI. |
| 14.3 No debug output | ✅ | No stack traces or framework banners in answers. |
| 14.4 Security headers | ✅ | Strict CSP without `unsafe-inline`/`unsafe-eval`, `frame-ancestors 'none'`, `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: same-origin`, `Permissions-Policy` (`src/web/app.ts`). The end-to-end test fails on any CSP violation. |
| 14.1 Container | ✅ | Runs as `node` (not root), read-only root file system, only `/data` writable; **new in M9:** all Linux capabilities dropped and `no-new-privileges` in `deploy/srv5/compose.yaml`. |

## Gaps and decisions

| Gap | Decision |
|---|---|
| Breached-password check (2.1.7) | Not implemented for 1.0: a handful of administrator accounts, server-side throttling, and the optional second factor. An offline check against a top list can be added later without changing the data model. |
| Update API over plain GET with Basic Auth (13.1) | Required by the DynDNS2 protocol and existing clients. Mitigated by HTTPS only, query credentials off by default, rate limits and the verification gate. |
| Update secrets also stored reversibly (2.4) | Accepted (M10), so that the update scripts can be shown again instead of only once. An update secret only allows changing the addresses of its own host. The copy is encrypted with a key derived from the app secret, which lives in a Docker secret outside the database, so a leaked database or backup alone does not reveal it. Showing it needs the user's own password and is audited. Without `DDNS_APP_SECRET` no copy is stored. |
| Single instance, in-memory rate limits | Limits are per process and reset on restart. Fine for one container; a second instance would need shared limits. |

## Accessibility (WCAG 2.1 AA)

The Playwright smoke test (`e2e/smoke.spec.ts`) runs axe with the WCAG 2.1 A/AA rules on every page of the UI and fails on any violation. Fixed in M9: the client configuration snippets and wide tables were not reachable by keyboard when they scroll (now focusable, named regions), and the green status badges had too little contrast in the light theme (4.4:1, now 5.7:1). The dark theme's badge colors were checked by hand (all above 7:1).
