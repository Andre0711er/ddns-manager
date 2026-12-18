import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** The schema of the Go docker-ddns-server as GORM creates it (taken from a real `ddns.db`). */
const LEGACY_SCHEMA = `
CREATE TABLE \`hosts\` (\`id\` integer PRIMARY KEY AUTOINCREMENT,\`created_at\` datetime,\`updated_at\` datetime,\`deleted_at\` datetime,\`hostname\` text NOT NULL,\`domain\` text NOT NULL,\`ip\` text,\`ttl\` integer,\`last_update\` datetime,\`user_name\` text,\`password\` text,CONSTRAINT \`uni_hosts_user_name\` UNIQUE (\`user_name\`));
CREATE INDEX \`idx_hosts_deleted_at\` ON \`hosts\`(\`deleted_at\`);
CREATE TABLE \`c_names\` (\`id\` integer PRIMARY KEY AUTOINCREMENT,\`created_at\` datetime,\`updated_at\` datetime,\`deleted_at\` datetime,\`hostname\` text NOT NULL,\`target_id\` integer,\`ttl\` integer,CONSTRAINT \`fk_c_names_target\` FOREIGN KEY (\`target_id\`) REFERENCES \`hosts\`(\`id\`));
CREATE INDEX \`idx_c_names_deleted_at\` ON \`c_names\`(\`deleted_at\`);
CREATE TABLE \`logs\` (\`id\` integer PRIMARY KEY AUTOINCREMENT,\`created_at\` datetime,\`updated_at\` datetime,\`deleted_at\` datetime,\`status\` numeric,\`message\` text,\`host_id\` integer,\`sent_ip\` text,\`caller_ip\` text,\`time_stamp\` datetime,\`user_agent\` text,CONSTRAINT \`fk_logs_host\` FOREIGN KEY (\`host_id\`) REFERENCES \`hosts\`(\`id\`));
CREATE INDEX \`idx_logs_deleted_at\` ON \`logs\`(\`deleted_at\`);
`;

/** A legacy database file with the given SQL run after the schema; returns its path. */
export function createLegacyDatabase(sql = ""): string {
  const path = join(mkdtempSync(join(tmpdir(), "ddns-legacy-")), "ddns.db");
  const db = new DatabaseSync(path);
  try {
    db.exec(LEGACY_SCHEMA);
    db.exec(sql);
  } finally {
    db.close();
  }
  return path;
}

/** Runs SQL on an existing legacy database (e.g. a later state of the old system). */
export function changeLegacyDatabase(path: string, sql: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

/** Typical content: two hosts (one soft-deleted), a CNAME and log entries. */
export const LEGACY_SAMPLE = `
INSERT INTO hosts (id, created_at, hostname, domain, ip, ttl, last_update, user_name, password) VALUES
  (1, '2026-09-23 08:00:00+00:00', 'home', 'dyndns.example.com', '203.0.113.10', 60, '2026-12-17 07:30:00.123456789+00:00', 'home', 'home-secret'),
  (2, '2026-09-23 08:00:00+00:00', 'office', 'dyndns.example.com', '2001:db8::10', 300, '2026-12-16 10:00:00+00:00', 'office', 'office-secret');
INSERT INTO hosts (id, created_at, deleted_at, hostname, domain, ip, ttl, user_name, password) VALUES
  (3, '2026-09-23 08:00:00+00:00', '2026-10-01 00:00:00+00:00', 'old', 'dyndns.example.com', '198.51.100.1', 60, 'old', 'old-secret');
INSERT INTO c_names (id, hostname, target_id, ttl) VALUES (1, 'www', 1, 60);
INSERT INTO logs (id, status, message, host_id, sent_ip, caller_ip, time_stamp, user_agent) VALUES
  (1, 1, 'No changes made', 1, '203.0.113.10', '203.0.113.10', '2026-12-17 07:30:00.123456789+00:00', 'curl/8.5.0'),
  (2, 0, 'Wrong password', 2, NULL, '198.51.100.7', '2026-12-17 08:00:00+00:00', 'curl/8.5.0');
`;
