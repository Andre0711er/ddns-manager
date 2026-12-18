# ddns-manager

Self-hosted DynDNS manager written in TypeScript with an htmx 4 web UI.
It replaces a [docker-ddns-server](https://github.com/benjaminbear/docker-ddns-server) setup plus a separate Hetzner sync middleware.

- DynDNS2-compatible update API (`/update`, `/nic/update`, `/v2/update`, `/v3/update`)
- Dual-stack: A and AAAA records per host
- Real user accounts with sessions, roles and audit log
- Event-driven sync to Hetzner Cloud DNS, plus signed webhooks on every change
- Fully unit-tested, with coverage gates enforced in CI

> **Status:** concept phase. Nothing is implemented yet.

## Documentation

- [Concept](docs/CONCEPT.md) – analysis of the current system, architecture, data model, security, testing strategy
- [Implementation plan](docs/IMPLEMENTATION_PLAN.md) – milestones, migration and cutover, risks, open decisions

## License

GPL-3.0, see [LICENSE](LICENSE).
