# ddns-manager

Self-hosted DynDNS manager written in TypeScript with an htmx 4 web UI.
It replaces a [docker-ddns-server](https://github.com/benjaminbear/docker-ddns-server) setup plus a separate Hetzner sync middleware.

- DynDNS2-compatible update API (`/update`, `/nic/update`, `/v2/update`, `/v3/update`)
- Dual-stack: A and AAAA records per host
- Real user accounts with sessions, roles and audit log
- Event-driven sync to Hetzner Cloud DNS, plus signed webhooks on every change
- Fully unit-tested, with coverage gates enforced in CI

> **Status:** milestones M0 (foundation), M1 (domain core) and M2 (persistence) are done.
> The DynDNS features follow in the next milestones, see the [implementation plan](docs/IMPLEMENTATION_PLAN.md).

## Quick start

Requirements: Node.js 26, as pinned in `.nvmrc` (CI and the Docker image use it too). Node.js 24 works, but may differ in details such as URL/IDN handling.

```bash
nvm use
npm ci
npm run dev
```

The server listens on port 8080; `GET /healthz` answers `{"status":"ok"}`.

With Docker:

```bash
docker build -t ddns-manager .
docker run --rm -p 8080:8080 ddns-manager
```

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

In the Docker image, `data/` points to the `/data` volume.

Further variables are added with the milestones that need them; the full list is in the [concept](docs/CONCEPT.md#311-configuration).

## Development

| Command | Purpose |
|---|---|
| `npm run dev` | Start with auto-reload |
| `npm run check` | Lint, typecheck and tests with coverage (same as CI) |
| `npm run test:watch` | Tests in watch mode |
| `npm run format` | Format and apply safe lint fixes |
| `npm run build` | Compile to `dist/` |

See [CONTRIBUTING.md](CONTRIBUTING.md) for conventions.

## Documentation

- [Concept](docs/CONCEPT.md) – analysis of the current system, architecture, data model, security, testing strategy
- [Implementation plan](docs/IMPLEMENTATION_PLAN.md) – milestones, migration and cutover, risks, open decisions

## License

GPL-3.0, see [LICENSE](LICENSE).
