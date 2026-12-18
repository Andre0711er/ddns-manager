import type {
  AuditLogRepository,
  Clock,
  CnameRepository,
  DomainRepository,
  HostRepository,
  OutboxRepository,
  RecoveryCodeRepository,
  SessionRepository,
  SettingsRepository,
  SyncStateRepository,
  TransactionRunner,
  UpdateLogRepository,
  UserRepository,
  WebhookDeliveryRepository,
  WebhookQueueRepository,
  WebhookRepository,
} from "../../../application/ports.js";
import type { Database } from "../database.js";
import { SqliteAuditLogRepository } from "./audit-log.js";
import { SqliteCnameRepository } from "./cnames.js";
import { SqliteDomainRepository } from "./domains.js";
import { SqliteHostRepository } from "./hosts.js";
import { SqliteOutboxRepository } from "./outbox.js";
import { SqliteRecoveryCodeRepository } from "./recovery-codes.js";
import { SqliteSessionRepository } from "./sessions.js";
import { SqliteSettingsRepository } from "./settings.js";
import { SqliteSyncStateRepository } from "./sync-state.js";
import { SqliteUpdateLogRepository } from "./update-log.js";
import { SqliteUserRepository } from "./users.js";
import {
  SqliteWebhookDeliveryRepository,
  SqliteWebhookQueueRepository,
  SqliteWebhookRepository,
} from "./webhooks.js";

export interface Repositories extends TransactionRunner {
  readonly domains: DomainRepository;
  readonly hosts: HostRepository;
  readonly cnames: CnameRepository;
  readonly updateLog: UpdateLogRepository;
  readonly outbox: OutboxRepository;
  readonly syncState: SyncStateRepository;
  readonly settings: SettingsRepository;
  readonly webhooks: WebhookRepository;
  readonly webhookDeliveries: WebhookDeliveryRepository;
  readonly webhookQueue: WebhookQueueRepository;
  readonly users: UserRepository;
  readonly sessions: SessionRepository;
  readonly recoveryCodes: RecoveryCodeRepository;
  readonly auditLog: AuditLogRepository;
}

export interface RepositoryOptions {
  /** Called whenever an event is appended to the outbox (inside the transaction). */
  readonly onEventAppended?: () => void;
}

export function createRepositories(
  db: Database,
  clock: Clock,
  options: RepositoryOptions = {},
): Repositories {
  return {
    transaction: (fn) => db.transaction(fn),
    domains: new SqliteDomainRepository(db, clock),
    hosts: new SqliteHostRepository(db, clock),
    cnames: new SqliteCnameRepository(db, clock),
    updateLog: new SqliteUpdateLogRepository(db, clock),
    outbox: new SqliteOutboxRepository(db, clock, options.onEventAppended),
    syncState: new SqliteSyncStateRepository(db, clock),
    settings: new SqliteSettingsRepository(db),
    webhooks: new SqliteWebhookRepository(db, clock),
    webhookDeliveries: new SqliteWebhookDeliveryRepository(db, clock),
    webhookQueue: new SqliteWebhookQueueRepository(db, clock),
    users: new SqliteUserRepository(db, clock),
    sessions: new SqliteSessionRepository(db, clock),
    recoveryCodes: new SqliteRecoveryCodeRepository(db, clock),
    auditLog: new SqliteAuditLogRepository(db, clock),
  };
}
