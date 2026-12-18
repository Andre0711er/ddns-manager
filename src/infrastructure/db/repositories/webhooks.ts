import { NotFoundError } from "../../../application/errors.js";
import type {
  Clock,
  NewWebhook,
  NewWebhookDelivery,
  WebhookChanges,
  WebhookDeliveryRepository,
  WebhookQueueItem,
  WebhookQueueRepository,
  WebhookQueueState,
  WebhookRepository,
} from "../../../application/ports.js";
import type { DeliveryStatus, Webhook, WebhookDelivery } from "../../../domain/entities.js";
import type { Database, SqlRow } from "../database.js";
import {
  bool,
  flag,
  integer,
  isoNow,
  nullableInteger,
  nullableText,
  text,
  translateConstraints,
} from "./rows.js";

function toWebhook(row: SqlRow): Webhook {
  return {
    id: integer(row, "id"),
    name: text(row, "name"),
    url: text(row, "url"),
    eventTypes: JSON.parse(text(row, "event_types")) as string[],
    active: bool(row, "active"),
    secretEnc: text(row, "secret_enc"),
    createdAt: text(row, "created_at"),
    updatedAt: text(row, "updated_at"),
  };
}

export class SqliteWebhookRepository implements WebhookRepository {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  create(webhook: NewWebhook): Webhook {
    const now = isoNow(this.clock);
    const { lastInsertRowid } = this.db.run(
      `INSERT INTO webhooks (name, url, secret_enc, event_types, active, created_at, updated_at)
       VALUES (:name, :url, :secretEnc, :eventTypes, :active, :now, :now)`,
      {
        name: webhook.name,
        url: webhook.url,
        secretEnc: webhook.secretEnc,
        eventTypes: JSON.stringify(webhook.eventTypes),
        active: flag(webhook.active),
        now,
      },
    );
    return this.findById(lastInsertRowid) as Webhook;
  }

  findById(id: number): Webhook | null {
    const row = this.db.get("SELECT * FROM webhooks WHERE id = :id", { id });
    return row === undefined ? null : toWebhook(row);
  }

  list(): Webhook[] {
    return this.db.all("SELECT * FROM webhooks ORDER BY name, id").map(toWebhook);
  }

  update(id: number, changes: WebhookChanges): Webhook {
    const current = this.findById(id);
    if (current === null) {
      throw new NotFoundError(`webhook ${id} does not exist`);
    }
    this.db.run(
      `UPDATE webhooks SET name = :name, url = :url, event_types = :eventTypes,
         active = :active, secret_enc = :secretEnc, updated_at = :now
       WHERE id = :id`,
      {
        id,
        name: changes.name ?? current.name,
        url: changes.url ?? current.url,
        eventTypes: JSON.stringify(changes.eventTypes ?? current.eventTypes),
        active: flag(changes.active ?? current.active),
        secretEnc: changes.secretEnc ?? current.secretEnc,
        now: isoNow(this.clock),
      },
    );
    return this.findById(id) as Webhook;
  }

  delete(id: number): boolean {
    return this.db.run("DELETE FROM webhooks WHERE id = :id", { id }).changes > 0;
  }
}

function toDelivery(row: SqlRow): WebhookDelivery {
  return {
    id: integer(row, "id"),
    webhookId: integer(row, "webhook_id"),
    eventId: text(row, "event_id"),
    attempt: integer(row, "attempt"),
    status: text(row, "status") as DeliveryStatus,
    httpStatus: nullableInteger(row, "http_status"),
    durationMs: nullableInteger(row, "duration_ms"),
    responseExcerpt: nullableText(row, "response_excerpt"),
    error: nullableText(row, "error"),
    at: text(row, "at"),
  };
}

export class SqliteWebhookDeliveryRepository implements WebhookDeliveryRepository {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  append(delivery: NewWebhookDelivery): WebhookDelivery {
    const { lastInsertRowid } = translateConstraints(
      { missingReference: "the webhook or the event no longer exists" },
      () =>
        this.db.run(
          `INSERT INTO webhook_deliveries
         (webhook_id, event_id, attempt, status, http_status, duration_ms, response_excerpt, error, at)
       VALUES (:webhookId, :eventId,
         (SELECT COALESCE(MAX(attempt), 0) + 1 FROM webhook_deliveries
          WHERE webhook_id = :webhookId AND event_id = :eventId),
         :status, :httpStatus, :durationMs, :responseExcerpt, :error, :now)`,
          { ...delivery, now: isoNow(this.clock) },
        ),
    );
    return toDelivery(
      this.db.get("SELECT * FROM webhook_deliveries WHERE id = :id", {
        id: lastInsertRowid,
      }) as SqlRow,
    );
  }

  listByWebhook(webhookId: number, limit: number): WebhookDelivery[] {
    return this.db
      .all(
        `SELECT * FROM webhook_deliveries WHERE webhook_id = :webhookId
         ORDER BY at DESC, id DESC LIMIT :limit`,
        { webhookId, limit },
      )
      .map(toDelivery);
  }
}

function toQueueItem(row: SqlRow): WebhookQueueItem {
  return {
    webhookId: integer(row, "webhook_id"),
    eventId: text(row, "event_id"),
    state: text(row, "state") as WebhookQueueState,
    attempts: integer(row, "attempts"),
    nextAttemptAt: text(row, "next_attempt_at"),
    lastError: nullableText(row, "last_error"),
  };
}

export class SqliteWebhookQueueRepository implements WebhookQueueRepository {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  enqueue(webhookId: number, eventId: string): boolean {
    const now = isoNow(this.clock);
    return (
      this.db.run(
        `INSERT INTO webhook_queue (webhook_id, event_id, state, next_attempt_at, created_at, updated_at)
         VALUES (:webhookId, :eventId, 'pending', :now, :now, :now)
         ON CONFLICT (webhook_id, event_id) DO NOTHING`,
        { webhookId, eventId, now },
      ).changes > 0
    );
  }

  findDue(limit: number): WebhookQueueItem[] {
    return this.db
      .all(
        `SELECT * FROM webhook_queue WHERE state = 'pending' AND next_attempt_at <= :now
         ORDER BY next_attempt_at, created_at, webhook_id LIMIT :limit`,
        { now: isoNow(this.clock), limit },
      )
      .map(toQueueItem);
  }

  find(webhookId: number, eventId: string): WebhookQueueItem | null {
    const row = this.db.get(
      "SELECT * FROM webhook_queue WHERE webhook_id = :webhookId AND event_id = :eventId",
      { webhookId, eventId },
    );
    return row === undefined ? null : toQueueItem(row);
  }

  markDelivered(webhookId: number, eventId: string, attempts: number): void {
    this.#update(webhookId, eventId, { state: "delivered", attempts, error: null });
  }

  markFailed(
    webhookId: number,
    eventId: string,
    attempts: number,
    error: string,
    nextAttemptAt: string,
  ): void {
    this.#update(webhookId, eventId, { state: "pending", attempts, error, next: nextAttemptAt });
  }

  markGivenUp(webhookId: number, eventId: string, attempts: number, error: string): void {
    this.#update(webhookId, eventId, { state: "given_up", attempts, error });
  }

  #update(
    webhookId: number,
    eventId: string,
    change: {
      readonly state: WebhookQueueState;
      readonly attempts: number;
      readonly error: string | null;
      readonly next?: string;
    },
  ): void {
    this.db.run(
      `UPDATE webhook_queue SET state = :state, attempts = :attempts, last_error = :error,
         next_attempt_at = COALESCE(:next, next_attempt_at), updated_at = :now
       WHERE webhook_id = :webhookId AND event_id = :eventId`,
      {
        webhookId,
        eventId,
        state: change.state,
        attempts: change.attempts,
        error: change.error,
        next: change.next ?? null,
        now: isoNow(this.clock),
      },
    );
  }
}
