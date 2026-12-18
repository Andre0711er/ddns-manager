# Webhooks

ddns-manager can notify other systems (n8n, ntfy, monitoring, …) whenever something changes. Each endpoint receives the events it subscribes to as signed HTTP `POST` requests.

## Events

| Event | When |
|---|---|
| `host.ip_changed` | A client reported a new IPv4 or IPv6 address (`source`: `update-api`), or the legacy import brought in a newer one (`legacy-import`) |
| `host.created`, `host.updated`, `host.deleted` | A host was changed in the admin UI or by the legacy import |
| `cname.created`, `cname.deleted` | A CNAME was changed in the admin UI or by the legacy import |
| `domain.updated` | Provider, default TTL or wildcards of a domain were changed in the admin UI |
| `sync.failed` | A record could not be written to the DNS provider for 24 hours |
| `dns.drift_detected` | The reconciler found and fixed a record that had been changed at the provider |
| `webhook.test` | Sent with "Send test"; only to that endpoint |

An endpoint subscribes to a list of event types, or to `*` for all of them, including types added later. An endpoint only receives events that occur after it was created.

The body is the event as JSON:

```json
{
  "id": "evt_01JFQ7Z3K2M8X4N6P9R1S5T7V0",
  "type": "host.ip_changed",
  "occurredAt": "2026-12-18T09:15:02.118Z",
  "data": {
    "fqdn": "home.dyndns.example.com",
    "ttl": 60,
    "ipv4": { "old": "198.51.100.23", "new": "203.0.113.7" },
    "ipv6": { "old": null, "new": null },
    "source": "update-api",
    "callerIp": "203.0.113.7",
    "userAgent": "curl/8.14.1"
  }
}
```

## Delivery

- Any `2xx` answer counts as delivered. Everything else, including redirects, is a failure.
- Each attempt waits at most 10 seconds for an answer.
- Deliveries run in their own queue, separate from the DNS sync: a slow or unreachable endpoint never delays DNS updates.
- Failed deliveries are retried after 10 s, 30 s, 2 min, 10 min, 1 h and then every 6 h, for up to 24 hours after the event. A longer `Retry-After` on `429` or `503` is honored. Deactivating or deleting an endpoint stops its pending deliveries.
- Each event is queued once per endpoint. Receivers should still de-duplicate by `webhook-id`: a retry after a lost answer carries the same id.
- Every attempt is logged with status, HTTP code, duration and the first 1 KB of the answer.

## Signature (Standard Webhooks)

Requests follow the [Standard Webhooks](https://www.standardwebhooks.com) specification, so existing libraries can verify them:

| Header | Content |
|---|---|
| `webhook-id` | The event id; the same for every attempt |
| `webhook-timestamp` | UNIX time in seconds of this attempt |
| `webhook-signature` | `v1,` + base64 of HMAC-SHA256 over `<webhook-id>.<webhook-timestamp>.<body>` |

The HMAC key is the base64-decoded part of the endpoint's secret after `whsec_`. The secret is shown once when the endpoint is created or its secret is rotated.

Receivers should check the signature against the raw body before parsing it, and reject timestamps more than five minutes away from their own clock (replay protection).

### Example receiver (TypeScript, Node.js ≥ 24)

No dependencies; the official `standardwebhooks` npm package does the same.

```ts
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

const secret = process.env.WEBHOOK_SECRET ?? ""; // "whsec_…"
const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
const TOLERANCE_SECONDS = 5 * 60;

function verify(id: string, timestamp: string, signatures: string, body: string): boolean {
  if (!/^\d+$/.test(timestamp)) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > TOLERANCE_SECONDS) return false;
  const expected = Buffer.from(
    `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64")}`,
  );
  return signatures.split(" ").some((candidate) => {
    const given = Buffer.from(candidate);
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

const seen = new Set<string>(); // use a persistent store in production

createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    const id = String(req.headers["webhook-id"] ?? "");
    const ok = verify(
      id,
      String(req.headers["webhook-timestamp"] ?? ""),
      String(req.headers["webhook-signature"] ?? ""),
      body,
    );
    if (!ok) {
      res.writeHead(401).end();
      return;
    }
    if (!seen.has(id)) {
      seen.add(id);
      const event = JSON.parse(body);
      console.log(event.type, event.data);
    }
    res.writeHead(204).end();
  });
}).listen(8080);
```

## Targets and SSRF protection

- `https` targets must resolve to public addresses only.
- Private, loopback, link-local and other non-public addresses, and plain `http`, are only allowed for targets inside `DDNS_WEBHOOK_ALLOWED_TARGETS`, e.g. `DDNS_WEBHOOK_ALLOWED_TARGETS=172.20.0.0/16` for an n8n container on the same Docker network.
- Every address a name resolves to is checked when the connection is made, so a DNS answer that changes after the check (DNS rebinding) cannot reach an internal address.
- URLs with credentials (`https://user:pass@…`) are rejected; redirects are never followed.

## Secrets at rest

Endpoint secrets are encrypted with AES-256-GCM. The key is derived from `DDNS_APP_SECRET` (at least 32 characters, best passed as `DDNS_APP_SECRET_FILE`). Without `DDNS_APP_SECRET`, webhooks cannot be created or delivered. If `DDNS_APP_SECRET` changes, existing secrets can no longer be decrypted; rotate the secrets of all endpoints afterwards.
