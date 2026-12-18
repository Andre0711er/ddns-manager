import type {
  Clock,
  CnameRepository,
  DomainRepository,
  HostRepository,
  OutboxRepository,
  SettingsRepository,
  SyncStateRepository,
  TransactionRunner,
  UpdateLogRepository,
  WebhookDeliveryRepository,
  WebhookQueueRepository,
  WebhookRepository,
} from "../../../application/ports.js";
import type { Database } from "../database.js";
import { SqliteCnameRepository } from "./cnames.js";
import { SqliteDomainRepository } from "./domains.js";
import { SqliteHostRepository } from "./hosts.js";
import { SqliteOutboxRepository } from "./outbox.js";
import { SqliteSettingsRepository } from "./settings.js";
import { SqliteSyncStateRepository } from "./sync-state.js";
import { SqliteUpdateLogRepository } from "./update-log.js";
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
  };
}
