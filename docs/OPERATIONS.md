# ddns-manager – Operations guide

How ddns-manager runs on srv5: first deployment, shadow operation next to the old Go server, cutover, rollback, backups and secret rotation. The files referenced here are in [`deploy/srv5`](../deploy/srv5).

Commands run on srv5 unless stated otherwise. `$NEW` is `/opt/docker/ddns-manager`, `$OLD` is `/opt/docker/dyndns` (the old stack, left untouched until the cleanup).

---

## 1. Layout

| Path in `$NEW` | Content |
|---|---|
| `compose.yaml` | From `deploy/srv5/compose.yaml`. Project name `ddns-manager`, network `proxy` |
| `.env` | From `deploy/srv5/.env.example`: version, host name, provider mode, listen addresses |
| `secrets/app_secret`, `secrets/hetzner_token` | Docker secrets, mode `600`, owner uid 1000 |
| `data/` | SQLite database, WAL files and `backups/`; owner uid 1000 (the image runs as `node`) |
| `bind/named.conf` | From `deploy/srv5/bind/named.conf`: includes the next two files |
| `bind/named.conf.options`, `bind/named.conf.local` | Copied unchanged from `$OLD/docker/dyndns/resources/named.conf` and `zones.conf` |
| `bind/cache/` | Secondary zones and managed keys; owner uid 53 (`bind` in the ISC image) |

The `bind` service has the compose profile `dns`: a plain `docker compose up -d` starts only ddns-manager, so it can run next to the old `ddns` container, which still holds port 53.

The old BIND zone `dyndns.ma-it.net` is not carried over: Hetzner is authoritative for those names (decision 1 in the implementation plan). The internal secondary zones are transferred again from their primary after the start.

## 2. First deployment (shadow operation)

Prerequisites:

- A released image: tag `vX.Y.Z` in GitHub, then `ghcr.io/andre0711er/ddns-manager:X.Y.Z` exists. While the package is private, sign in once: `docker login ghcr.io` with a token that has `read:packages`.
- A DNS record for the temporary host name at Hetzner, e.g. `dyndns-next` as CNAME to `srv5.ma-it.net`.

```bash
sudo install -d -o 1000 -g 1000 -m 750 /opt/docker/ddns-manager
cd /opt/docker/ddns-manager
install -d -m 700 secrets && install -d -m 750 data && install -d -m 755 bind
sudo install -d -o 53 -g 53 -m 750 bind/cache   # only the cache belongs to bind (uid 53)
# copy compose.yaml, .env.example (as .env) and bind/named.conf from deploy/srv5
cp ../dyndns/docker/dyndns/resources/named.conf bind/named.conf.options
cp ../dyndns/docker/dyndns/resources/zones.conf bind/named.conf.local
openssl rand -base64 48 | tr -d '\n' > secrets/app_secret
printf '%s' '<Hetzner API token>' > secrets/hetzner_token   # the token from $OLD/.env
chmod 600 secrets/*
```

In `.env`: `DDNS_PUBLIC_HOST=dyndns-next.ma-it.net`, `DDNS_PROVIDER_MODE=dry-run`, `DDNS_TRUSTED_PROXIES` with the subnets of the `proxy` network (`docker network inspect proxy`), and the four `DNS_LISTEN_*` addresses from the `ports` of the old `ddns` service.

```bash
docker compose pull && docker compose up -d
docker compose exec ddns-manager node dist/cli/main.js user:create admin --admin
```

Then import a copy of the legacy database and compare the result with Hetzner:

```bash
cp ../dyndns/docker/dyndns/resources/database/ddns.db data/legacy.db
docker compose exec ddns-manager node dist/cli/main.js import-legacy /data/legacy.db \
  --zone dyndns.ma-it.net=ma-it.net --dry-run
docker compose exec ddns-manager node dist/cli/main.js import-legacy /data/legacy.db \
  --zone dyndns.ma-it.net=ma-it.net
docker compose exec ddns-manager node dist/cli/main.js dns:check
rm data/legacy.db   # holds the plain-text passwords
```

The old database uses a rollback journal (no `-wal` file), so a plain copy is consistent unless an update is written at that very moment; if the import reports a malformed file, copy it again.

The import keeps an encrypted copy of each legacy password (the app secret is in place), so every imported host offers its update scripts under "Client configuration" right away; they replace the old scripts after the cutover. Hosts imported without the app secret get their copy at the next import run.

`dns:check` reads the zone from Hetzner once and changes nothing, whatever `DDNS_PROVIDER_MODE` says. Every line should start with `=` (matches). `+` means the record would be created, `~` that it would be changed, and `?` that the zone has a record at a managed name that ddns-manager would leave alone (e.g. an AAAA set by hand). Exit code `0` means all records match.

During shadow operation the old stack keeps serving clients and writing to Hetzner; ddns-manager only logs what it would write (dry run). Repeat the import before the cutover; it is safe to run again (see the README).

## 3. Pilot

Stay in `dry-run` during shadow operation. In `live` mode the reconciler would write every imported host to Hetzner from the new database, while the old middleware keeps writing the addresses that clients report to the old server: the two would overwrite each other.

1. Create a test host, e.g. `test.dyndns.ma-it.net`, in the admin UI.
2. Send updates over IPv4 and IPv6 (`curl -4`/`curl -6` to `https://dyndns-next.ma-it.net/nic/update`, or `myip`/`myipv6`). Check the answers, the update log and the log line `dry run` with the records that would be written.
3. Add a webhook to a test receiver, use "Send test", and check that an update delivers `host.ip_changed`.
4. Open "Client configuration" of the test host, run the update script that fits a test machine (curl, wget or PowerShell) and check its log file and the update log.
5. Writing to Hetzner is checked right after the cutover with the same test host (step 5 there).

## 4. Cutover (maintenance window, about 15 minutes)

1. Stop the old services, keeping them for a rollback. From now on no update reaches the old database, so the final import below has the last state:
   ```bash
   cd /opt/docker/dyndns && docker compose stop ddns application
   ```
2. Final import: copy `ddns.db` again, run `import-legacy` (`--dry-run` first), then `dns:check`. Every line should start with `=`; otherwise check before going live.
3. Start BIND and test the internal resolver:
   ```bash
   cd /opt/docker/ddns-manager && docker compose --profile dns up -d bind
   docker compose logs bind | grep -iE "error|running"
   dig @127.0.0.1 srv5.ma-it.net +short          # recursion
   dig @127.0.0.1 ma-it.lan SOA +short          # secondary zone
   ```
4. In `.env`: `DDNS_PUBLIC_HOST=dyndns.ma-it.net` and `DDNS_PROVIDER_MODE=live`, then `docker compose up -d ddns-manager`. The old `ddns` container must be stopped first: nginx-proxy would otherwise spread requests for the same host name over both containers.
5. Watch the logs (`docker compose logs -f ddns-manager`). Send an update for the test host and check the record at one of the zone's name servers (`dig NS ma-it.net +short`, then `dig @<name server> test.dyndns.ma-it.net A`). Trigger one update per site and check the update log in the UI and the records with `dns:check`. The reconciler first runs one `DDNS_RECONCILE_INTERVAL` (1 hour by default) after the start; the final `dns:check` in step 2 already showed that Hetzner matches.
6. Remove the temporary DNS record `dyndns-next`.

## 5. Rollback

```bash
cd /opt/docker/ddns-manager && docker compose --profile dns down
cd /opt/docker/dyndns && docker compose up -d
```

The old middleware then reconciles Hetzner with the old database again; the next client update fixes any difference. The new database stays in `$NEW/data` for a later attempt.

## 6. IPv6 for nginx-proxy

`proxy-web` listens on the public IPv4 address only, so the update URL cannot be reached over IPv6 today. Docker on srv5 has IPv6 enabled and the `proxy` network has an IPv6 prefix, so only the proxy stack needs changes, in `/opt/docker/proxy`:

1. In `.env`: `IPv6=<public IPv6 address of srv5>`.
2. In `docker-compose.yml`, enable the two commented `${IPv6:-::0}` port lines of `nginx-proxy-automation-web`, and add `ENABLE_IPV6: "true"` to the environment of **`nginx-proxy-automation-gen`**. The template (`nginx.tmpl`) reads the variable from the docker-gen container, which writes the configuration; set only on the web container (where it is commented out today), it has no effect.
3. `docker compose up -d`, then check `docker exec proxy-web grep -c 'listen \[::\]' /etc/nginx/conf.d/default.conf` (not 0) and, from outside, `curl -6 https://dyndns.ma-it.net/healthz`.

**Only after the cutover, or with clients pinned to IPv4.** The old Go server keeps a single `ip` per host and its middleware writes only A records. Once `dyndns.ma-it.net` answers over IPv6, a dual-stack client that does not send `myip` reaches it over IPv6, the old server stores the IPv6 address as `ip`, and the host's A record at Hetzner is no longer updated. While the old stack runs, clients must call `curl -4` (or send `myip`).

**Check the client address afterwards.** Published IPv6 ports must reach nginx with the real client address (Docker's ip6tables NAT, the default since Docker 27). If they arrive through the userland proxy instead, nginx sees the network gateway as the client. Because `realip.conf` trusts `172.16.0.0/12` with `real_ip_header X-Forwarded-For`, a client could then set its own address through that header. Send an update over IPv6 without `myip` and check that the update log shows the client's real IPv6 address, not an address of the `proxy` network.

## 7. Backups and restore

ddns-manager writes a consistent copy of its database (`VACUUM INTO`) to `data/backups/` at startup and then every 24 hours, keeping `DDNS_BACKUP_KEEP` copies (7 by default). Copy `data/backups/` off the host as part of the server backup; the copies do not contain secrets in plain text (update secrets are Argon2id hashes plus copies encrypted with the app secret, webhook and TOTP secrets are encrypted with the app secret). Keep `secrets/` in the server backup too: without the same app secret, webhooks cannot be delivered after a restore.

Restore:

```bash
cd /opt/docker/ddns-manager && docker compose stop ddns-manager
mv data/ddns-manager.db data/ddns-manager.db.broken
rm -f data/ddns-manager.db-wal data/ddns-manager.db-shm
cp data/backups/ddns-manager-<timestamp>.db data/ddns-manager.db
docker compose start ddns-manager
docker compose exec ddns-manager node dist/cli/main.js dns:check
```

Addresses reported after the backup are lost; the next update of each client restores them. Run `dns:check` (or wait for the reconciler) to see whether Hetzner differs.

## 8. Rotating secrets

| Secret | How | Effect |
|---|---|---|
| Hetzner API token | Create a new token in the Hetzner console, write it to `secrets/hetzner_token`, `docker compose up -d --force-recreate ddns-manager`, check the logs, delete the old token | None; pending syncs are retried |
| App secret (`DDNS_APP_SECRET`) | Write a new value to `secrets/app_secret` and recreate the container, then use "New secret" on every webhook and update the receivers. Users with two-factor sign-in need a reset (`user:reset-2fa <name>` or "Reset two-factor sign-in" on the user's page) and set it up again. To show a host's client configuration again, give it a new update secret (and update its client) | Stored webhook and TOTP secrets cannot be decrypted with the new value, and recovery codes no longer match: deliveries fail until each webhook has a new secret, and sign-ins with two-factor sign-in fail until it is reset. Clients keep working: the update API checks the hashes, only the stored copies of update secrets can no longer be shown |
| Lost authenticator app | Sign in with a recovery code, then turn two-factor sign-in off and on again on the profile page. Without recovery codes, an administrator resets it; an administrator locked out themselves runs `user:reset-2fa <name>` | The user sets it up again |
| Update secret of a host | Admin UI: host → "New update secret" | The client must be updated at once |
| Admin password | Profile → "Change password"; forgotten: `user:reset-password <name>` | Ends the user's other sessions |

## 9. Cleanup (after 1–2 weeks without problems)

1. `cd /opt/docker/dyndns && docker compose down`, then remove the old images (`dyndns-ddns`, `dyndns-application`, `dyndns-application-builder`).
2. Archive `$OLD` (with `ddns.db` and `.env`) off the host, then delete it. Both hold secrets: the plain-text update passwords and the Hetzner token.
