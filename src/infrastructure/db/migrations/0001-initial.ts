import type { Migration } from "../migrator.js";

/**
 * Initial schema. Conventions: STRICT tables, timestamps as ISO 8601 UTC text,
 * booleans as INTEGER 0/1 with CHECK constraints, IP addresses in canonical text form.
 */
export const migration: Migration = {
  id: 1,
  name: "initial",
  sql: `
CREATE TABLE users (
  id                   INTEGER PRIMARY KEY,
  username             TEXT NOT NULL UNIQUE COLLATE NOCASE,
  email                TEXT UNIQUE COLLATE NOCASE,
  password_hash        TEXT NOT NULL,
  role                 TEXT NOT NULL CHECK (role IN ('admin', 'user')),
  totp_secret_enc      TEXT,
  must_change_password INTEGER NOT NULL DEFAULT 0 CHECK (must_change_password IN (0, 1)),
  disabled_at          TEXT,
  last_login_at        TEXT,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL
) STRICT;

CREATE TABLE sessions (
  id_hash      TEXT PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  csrf_token   TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  ip           TEXT,
  user_agent   TEXT
) STRICT;
CREATE INDEX sessions_user_id ON sessions (user_id);
CREATE INDEX sessions_expires_at ON sessions (expires_at);

CREATE TABLE domains (
  id             INTEGER PRIMARY KEY,
  fqdn           TEXT NOT NULL UNIQUE,
  provider       TEXT NOT NULL CHECK (provider IN ('hetzner', 'dry-run')),
  zone           TEXT NOT NULL,
  default_ttl    INTEGER NOT NULL CHECK (default_ttl BETWEEN 60 AND 86400),
  allow_wildcard INTEGER NOT NULL DEFAULT 0 CHECK (allow_wildcard IN (0, 1)),
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  CHECK (fqdn = zone OR fqdn LIKE '%.' || zone)
) STRICT;

CREATE TABLE hosts (
  id                 INTEGER PRIMARY KEY,
  domain_id          INTEGER NOT NULL REFERENCES domains (id) ON DELETE RESTRICT,
  hostname           TEXT NOT NULL,
  ipv4               TEXT,
  ipv4_updated_at    TEXT,
  ipv6               TEXT,
  ipv6_updated_at    TEXT,
  ipv4_enabled       INTEGER NOT NULL DEFAULT 1 CHECK (ipv4_enabled IN (0, 1)),
  ipv6_enabled       INTEGER NOT NULL DEFAULT 1 CHECK (ipv6_enabled IN (0, 1)),
  allow_private_ips  INTEGER NOT NULL DEFAULT 0 CHECK (allow_private_ips IN (0, 1)),
  ttl                INTEGER NOT NULL CHECK (ttl BETWEEN 60 AND 86400),
  update_username    TEXT NOT NULL UNIQUE,
  update_secret_hash TEXT NOT NULL,
  owner_user_id      INTEGER REFERENCES users (id) ON DELETE SET NULL,
  description        TEXT NOT NULL DEFAULT '',
  enabled            INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  UNIQUE (domain_id, hostname)
) STRICT;
CREATE INDEX hosts_owner_user_id ON hosts (owner_user_id);

CREATE TABLE cnames (
  id             INTEGER PRIMARY KEY,
  domain_id      INTEGER NOT NULL REFERENCES domains (id) ON DELETE RESTRICT,
  hostname       TEXT NOT NULL,
  target_host_id INTEGER NOT NULL REFERENCES hosts (id) ON DELETE CASCADE,
  ttl            INTEGER NOT NULL CHECK (ttl BETWEEN 60 AND 86400),
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  UNIQUE (domain_id, hostname)
) STRICT;
CREATE INDEX cnames_target_host_id ON cnames (target_host_id);

-- A name may be either a host or a CNAME within a domain, never both.
CREATE TRIGGER hosts_name_not_cname BEFORE INSERT ON hosts
WHEN EXISTS (SELECT 1 FROM cnames WHERE domain_id = NEW.domain_id AND hostname = NEW.hostname)
BEGIN SELECT RAISE(ABORT, 'name already used by a CNAME'); END;

CREATE TRIGGER cnames_name_not_host BEFORE INSERT ON cnames
WHEN EXISTS (SELECT 1 FROM hosts WHERE domain_id = NEW.domain_id AND hostname = NEW.hostname)
BEGIN SELECT RAISE(ABORT, 'name already used by a host'); END;

CREATE TRIGGER hosts_rename_not_cname BEFORE UPDATE OF domain_id, hostname ON hosts
WHEN EXISTS (SELECT 1 FROM cnames WHERE domain_id = NEW.domain_id AND hostname = NEW.hostname)
BEGIN SELECT RAISE(ABORT, 'name already used by a CNAME'); END;

CREATE TRIGGER cnames_rename_not_host BEFORE UPDATE OF domain_id, hostname ON cnames
WHEN EXISTS (SELECT 1 FROM hosts WHERE domain_id = NEW.domain_id AND hostname = NEW.hostname)
BEGIN SELECT RAISE(ABORT, 'name already used by a host'); END;

CREATE TABLE update_log (
  id         INTEGER PRIMARY KEY,
  host_id    INTEGER REFERENCES hosts (id) ON DELETE CASCADE,
  at         TEXT NOT NULL,
  result     TEXT NOT NULL,
  message    TEXT NOT NULL,
  sent_ipv4  TEXT,
  sent_ipv6  TEXT,
  caller_ip  TEXT,
  user_agent TEXT
) STRICT;
CREATE INDEX update_log_host_at ON update_log (host_id, at);
CREATE INDEX update_log_at ON update_log (at);

CREATE TABLE sync_state (
  provider      TEXT NOT NULL,
  record_name   TEXT NOT NULL,
  record_type   TEXT NOT NULL CHECK (record_type IN ('A', 'AAAA', 'CNAME')),
  desired_value TEXT,
  synced_value  TEXT,
  status        TEXT NOT NULL CHECK (status IN ('pending', 'synced', 'failed')),
  last_error    TEXT,
  synced_at     TEXT,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (provider, record_name, record_type)
) STRICT;

-- seq gives a strict processing order; ULIDs alone are not monotonic within a millisecond.
CREATE TABLE outbox_events (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  id              TEXT NOT NULL UNIQUE,
  type            TEXT NOT NULL,
  payload         TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  processed_at    TEXT,
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  last_error      TEXT
) STRICT;
CREATE INDEX outbox_events_due ON outbox_events (processed_at, next_attempt_at);

CREATE TABLE webhooks (
  id          INTEGER PRIMARY KEY,
  name        TEXT NOT NULL,
  url         TEXT NOT NULL,
  secret_enc  TEXT NOT NULL,
  event_types TEXT NOT NULL,
  active      INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
) STRICT;

CREATE TABLE webhook_deliveries (
  id               INTEGER PRIMARY KEY,
  webhook_id       INTEGER NOT NULL REFERENCES webhooks (id) ON DELETE CASCADE,
  event_id         TEXT NOT NULL REFERENCES outbox_events (id) ON DELETE CASCADE,
  attempt          INTEGER NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'failed')),
  http_status      INTEGER,
  duration_ms      INTEGER,
  response_excerpt TEXT,
  at               TEXT NOT NULL
) STRICT;
CREATE INDEX webhook_deliveries_webhook ON webhook_deliveries (webhook_id, at);
CREATE INDEX webhook_deliveries_event ON webhook_deliveries (event_id);

CREATE TABLE audit_log (
  id        INTEGER PRIMARY KEY,
  user_id   INTEGER REFERENCES users (id) ON DELETE SET NULL,
  action    TEXT NOT NULL,
  entity    TEXT NOT NULL,
  entity_id TEXT,
  diff      TEXT,
  at        TEXT NOT NULL,
  ip        TEXT
) STRICT;
CREATE INDEX audit_log_at ON audit_log (at);

CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
`,
};
