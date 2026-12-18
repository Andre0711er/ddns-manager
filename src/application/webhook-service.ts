/**
 * Webhook endpoints: management, signed delivery of outbox events, delivery
 * log, test events and redelivery. Signing secrets are stored encrypted.
 */
import type { Webhook, WebhookDelivery } from "../domain/entities.js";
import { type AnyDomainEvent, createEvent, EVENT_TYPES, type EventType } from "../domain/events.js";
import type { IdGenerator } from "../domain/ulid.js";
import { type Actor, audit, type Diff, diffFields, requireAdmin } from "./actor.js";
import {
  MissingReferenceError,
  NotFoundError,
  ValidationError,
  WebhookSendError,
} from "./errors.js";
import type {
  AuditLogRepository,
  Clock,
  EventHandler,
  NewWebhookDelivery,
  OutboxRepository,
  SecretBox,
  ServiceLogger,
  TransactionRunner,
  WebhookDeliveryRepository,
  WebhookQueueItem,
  WebhookQueueRepository,
  WebhookRepository,
  WebhookSender,
} from "./ports.js";
import { nextAttemptAt } from "./retry-policy.js";

/** Subscribes to every event type, including ones added later. */
export const ALL_EVENTS = "*";
/** Test events only go to the endpoint they are sent to. */
export const SUBSCRIBABLE_EVENT_TYPES: readonly EventType[] = EVENT_TYPES.filter(
  (type) => type !== "webhook.test",
);
export const MAX_NAME_LENGTH = 100;
export const MAX_URL_LENGTH = 2048;
const SECRET_CONTEXT = "webhook-secret";

export interface WebhookInput {
  readonly name: string;
  readonly url: string;
  readonly eventTypes: readonly string[];
  readonly active?: boolean;
}

export interface WebhookServiceDependencies {
  readonly repositories: TransactionRunner & {
    readonly webhooks: WebhookRepository;
    readonly webhookDeliveries: WebhookDeliveryRepository;
    readonly webhookQueue: WebhookQueueRepository;
    readonly outbox: OutboxRepository;
    readonly auditLog: AuditLogRepository;
  };
  readonly sender: WebhookSender;
  /** `null` when DDNS_APP_SECRET is not set: webhooks can then not be created or delivered. */
  readonly secretBox: SecretBox | null;
  readonly newSecret: () => string;
  readonly clock: Clock;
  readonly newId: IdGenerator;
  readonly logger: ServiceLogger;
  /** Called after events were queued, e.g. to wake the delivery worker. */
  readonly onQueued?: () => void;
}

/** Scheme, host and port of a URL; paths and queries of webhook URLs often carry tokens. */
function originOf(url: string): string {
  return new URL(url).origin;
}

export function subscribes(webhook: Webhook, type: EventType): boolean {
  return (
    webhook.active &&
    type !== "webhook.test" &&
    (webhook.eventTypes.includes(ALL_EVENTS) || webhook.eventTypes.includes(type))
  );
}

export class WebhookService {
  readonly #deps: WebhookServiceDependencies;

  constructor(dependencies: WebhookServiceDependencies) {
    this.#deps = dependencies;
  }

  /** Whether secrets can be stored, i.e. DDNS_APP_SECRET is set. */
  get canStoreSecrets(): boolean {
    return this.#deps.secretBox !== null;
  }

  /** All endpoints. @throws ForbiddenError (admins only) */
  list(actor: Actor): Webhook[] {
    requireAdmin(actor);
    return this.#deps.repositories.webhooks.list();
  }

  /** @throws ForbiddenError, NotFoundError */
  get(actor: Actor, id: number): Webhook {
    requireAdmin(actor);
    return this.#find(id);
  }

  /**
   * Creates an endpoint with a new signing secret. The secret is returned only
   * here (and by `rotateSecret`); afterwards it is stored encrypted.
   * @throws ForbiddenError, ValidationError
   */
  create(
    actor: Actor,
    input: WebhookInput,
  ): { readonly webhook: Webhook; readonly secret: string } {
    requireAdmin(actor);
    const box = this.#box();
    const secret = this.#deps.newSecret();
    const fields = {
      name: this.#name(input.name),
      url: this.#url(input.url),
      eventTypes: this.#eventTypes(input.eventTypes),
      active: input.active ?? true,
    };
    const { webhooks, auditLog } = this.#deps.repositories;
    const webhook = this.#deps.repositories.transaction(() => {
      const created = webhooks.create({ ...fields, secretEnc: box.seal(secret, SECRET_CONTEXT) });
      audit(auditLog, actor, "webhook.created", "webhook", created.id, {
        name: created.name,
        target: originOf(created.url),
        eventTypes: created.eventTypes,
        active: created.active,
      });
      return created;
    });
    this.#deps.logger.info(
      { webhookId: webhook.id, target: originOf(webhook.url) },
      "webhook created",
    );
    return { webhook, secret };
  }

  /** @throws ForbiddenError, NotFoundError, ValidationError */
  update(actor: Actor, id: number, changes: Partial<WebhookInput>): Webhook {
    requireAdmin(actor);
    const current = this.#find(id);
    const fields = {
      ...(changes.name === undefined ? {} : { name: this.#name(changes.name) }),
      ...(changes.url === undefined ? {} : { url: this.#url(changes.url) }),
      ...(changes.eventTypes === undefined
        ? {}
        : { eventTypes: this.#eventTypes(changes.eventTypes) }),
      ...(changes.active === undefined ? {} : { active: changes.active }),
    };
    const { webhooks, auditLog } = this.#deps.repositories;
    return this.#deps.repositories.transaction(() => {
      const updated = webhooks.update(id, fields);
      const summary = (webhook: Webhook) => ({
        ...webhook,
        eventTypes: webhook.eventTypes.join(","),
      });
      const diff: Diff = {
        ...diffFields(summary(current), summary(updated), ["name", "eventTypes", "active"]),
      };
      if (current.url !== updated.url) {
        // Only the origins: the full URL may carry a token.
        diff["url"] = { old: originOf(current.url), new: originOf(updated.url) };
      }
      if (Object.keys(diff).length > 0) {
        audit(auditLog, actor, "webhook.updated", "webhook", id, diff);
      }
      return updated;
    });
  }

  /**
   * Replaces the signing secret and returns the new one.
   * @throws ForbiddenError, NotFoundError, ValidationError
   */
  rotateSecret(actor: Actor, id: number): string {
    requireAdmin(actor);
    const box = this.#box();
    this.#find(id);
    const secret = this.#deps.newSecret();
    const { webhooks, auditLog } = this.#deps.repositories;
    this.#deps.repositories.transaction(() => {
      webhooks.update(id, { secretEnc: box.seal(secret, SECRET_CONTEXT) });
      audit(auditLog, actor, "webhook.secret_rotated", "webhook", id);
    });
    return secret;
  }

  /** @throws ForbiddenError */
  delete(actor: Actor, id: number): boolean {
    requireAdmin(actor);
    const current = this.#deps.repositories.webhooks.findById(id);
    if (current === null) {
      return false;
    }
    const { webhooks, auditLog } = this.#deps.repositories;
    return this.#deps.repositories.transaction(() => {
      webhooks.delete(id);
      audit(auditLog, actor, "webhook.deleted", "webhook", id, { name: current.name });
      return true;
    });
  }

  /** @throws ForbiddenError */
  deliveries(actor: Actor, id: number, limit: number): WebhookDelivery[] {
    requireAdmin(actor);
    return this.#deps.repositories.webhookDeliveries.listByWebhook(id, limit);
  }

  /**
   * Sends a `webhook.test` event to this endpoint only, even if it is inactive.
   * @throws ForbiddenError, NotFoundError
   */
  async sendTest(actor: Actor, id: number, signal?: AbortSignal): Promise<WebhookDelivery> {
    requireAdmin(actor);
    const webhook = this.#find(id);
    const { repositories } = this.#deps;
    const event = createEvent(
      "webhook.test",
      { message: `Test event from ddns-manager for "${webhook.name}"` },
      this.#eventContext(),
    );
    // Stored (for the delivery log) but already processed, so the dispatcher leaves it alone.
    repositories.transaction(() => {
      repositories.outbox.append(event);
      repositories.outbox.markProcessed(event.id);
    });
    return this.#deliveredOrGone(webhook, await this.#deliver(webhook, event, signal));
  }

  /** Sends a stored event to this endpoint again. @throws ForbiddenError, NotFoundError */
  async redeliver(
    actor: Actor,
    id: number,
    eventId: string,
    signal?: AbortSignal,
  ): Promise<WebhookDelivery> {
    requireAdmin(actor);
    const webhook = this.#find(id);
    const event = this.#deps.repositories.outbox.findEvent(eventId);
    if (event === null) {
      throw new NotFoundError(`event ${eventId} does not exist (any more)`);
    }
    return this.#deliveredOrGone(webhook, await this.#deliver(webhook, event, signal));
  }

  #find(id: number): Webhook {
    const webhook = this.#deps.repositories.webhooks.findById(id);
    if (webhook === null) {
      throw new NotFoundError(`webhook ${id} does not exist`);
    }
    return webhook;
  }

  /**
   * The outbox handler: queues each event for every active endpoint that
   * subscribes to it and existed when the event occurred. It only writes to the
   * database, so endpoints never slow down the outbox (and with it the DNS
   * sync); `deliverQueued` does the HTTP work in its own queue.
   */
  handler(): EventHandler {
    return {
      name: "webhooks",
      handle: async (event) => {
        const { webhooks, webhookQueue } = this.#deps.repositories;
        let queued = false;
        for (const webhook of webhooks.list()) {
          if (subscribes(webhook, event.type) && webhook.createdAt <= event.occurredAt) {
            queued = webhookQueue.enqueue(webhook.id, event.id) || queued;
          }
        }
        if (queued) {
          this.#deps.onQueued?.();
        }
      },
    };
  }

  /**
   * Delivers one queued event and records the outcome: delivered, retry later
   * (same schedule as the outbox, `Retry-After` honored) or given up after 24 h.
   */
  async deliverQueued(item: WebhookQueueItem, signal?: AbortSignal): Promise<void> {
    const { webhooks, webhookQueue, outbox } = this.#deps.repositories;
    const { webhookId, eventId } = item;
    const webhook = webhooks.findById(webhookId);
    if (webhook === null) {
      return; // deleted; its queue rows went with it
    }
    const event = outbox.findEvent(eventId);
    if (event === null) {
      webhookQueue.markGivenUp(webhookId, eventId, item.attempts, "the event no longer exists");
      return;
    }
    if (!webhook.active) {
      webhookQueue.markGivenUp(webhookId, eventId, item.attempts, "the webhook was deactivated");
      return;
    }

    const { delivery, retryAfterMs } = await this.#deliver(webhook, event, signal);
    if (delivery === null) {
      return; // the webhook or the event was deleted during the delivery
    }
    const attempts = item.attempts + 1;
    if (delivery.status === "delivered") {
      webhookQueue.markDelivered(webhookId, eventId, attempts);
      return;
    }
    const error = delivery.error ?? `HTTP ${delivery.httpStatus}`;
    const next = nextAttemptAt({
      occurredAt: Date.parse(event.occurredAt),
      now: this.#deps.clock.now(),
      attempts,
      retryAfterMs,
    });
    if (next === null) {
      webhookQueue.markGivenUp(
        webhookId,
        eventId,
        attempts,
        `gave up after ${attempts} attempts: ${error}`,
      );
      this.#deps.logger.warn({ webhookId, eventId, attempts, error }, "webhook delivery given up");
    } else {
      webhookQueue.markFailed(webhookId, eventId, attempts, error, new Date(next).toISOString());
    }
  }

  #deliveredOrGone(
    webhook: Webhook,
    result: { readonly delivery: WebhookDelivery | null },
  ): WebhookDelivery {
    if (result.delivery === null) {
      throw new NotFoundError(`webhook ${webhook.id} was deleted during the delivery`);
    }
    return result.delivery;
  }

  async #deliver(
    webhook: Webhook,
    event: AnyDomainEvent,
    signal: AbortSignal | undefined,
  ): Promise<{
    /** `null` if the webhook or the event was deleted meanwhile. */
    readonly delivery: WebhookDelivery | null;
    readonly retryAfterMs?: number | undefined;
  }> {
    const { webhookDeliveries } = this.#deps.repositories;
    const base = { webhookId: webhook.id, eventId: event.id };
    const record = (entry: Omit<NewWebhookDelivery, "webhookId" | "eventId">) => {
      try {
        return webhookDeliveries.append({ ...base, ...entry });
      } catch (error) {
        if (error instanceof MissingReferenceError) return null;
        throw error;
      }
    };
    const failed = (error: string) =>
      record({
        status: "failed",
        httpStatus: null,
        durationMs: null,
        responseExcerpt: null,
        error,
      });

    let secret: string;
    try {
      secret = this.#box().open(webhook.secretEnc, SECRET_CONTEXT);
    } catch (error) {
      const delivery = failed(
        error instanceof ValidationError
          ? error.message
          : "cannot decrypt the signing secret (was DDNS_APP_SECRET changed?)",
      );
      this.#logFailure(delivery);
      return { delivery };
    }

    try {
      const response = await this.#deps.sender.send(
        { url: webhook.url, messageId: event.id, body: JSON.stringify(event), secret },
        signal,
      );
      const ok = response.status >= 200 && response.status < 300;
      const delivery = record({
        status: ok ? "delivered" : "failed",
        httpStatus: response.status,
        durationMs: response.durationMs,
        responseExcerpt: response.excerpt,
        error: null,
      });
      if (delivery === null) {
        return { delivery };
      }
      if (ok) {
        this.#deps.logger.info(
          { webhookId: webhook.id, eventId: event.id, status: response.status },
          "webhook delivered",
        );
      } else {
        this.#logFailure(delivery);
      }
      return { delivery, retryAfterMs: response.retryAfterMs };
    } catch (error) {
      if (!(error instanceof WebhookSendError)) throw error;
      const delivery = failed(error.message);
      this.#logFailure(delivery);
      return { delivery };
    }
  }

  #logFailure(delivery: WebhookDelivery | null): void {
    if (delivery === null) return;
    this.#deps.logger.warn(
      {
        webhookId: delivery.webhookId,
        eventId: delivery.eventId,
        attempt: delivery.attempt,
        status: delivery.httpStatus,
        error: delivery.error,
      },
      "webhook delivery failed",
    );
  }

  #box(): SecretBox {
    if (this.#deps.secretBox === null) {
      throw new ValidationError("webhooks need DDNS_APP_SECRET to be set");
    }
    return this.#deps.secretBox;
  }

  #name(name: string): string {
    const trimmed = name.trim();
    if (trimmed === "" || trimmed.length > MAX_NAME_LENGTH) {
      throw new ValidationError(`the name must have 1 to ${MAX_NAME_LENGTH} characters`, {
        field: "name",
      });
    }
    return trimmed;
  }

  #url(url: string): string {
    const trimmed = url.trim();
    if (trimmed.length > MAX_URL_LENGTH) {
      throw new ValidationError(`the URL must not be longer than ${MAX_URL_LENGTH} characters`, {
        field: "url",
      });
    }
    const problem = this.#deps.sender.checkUrl(trimmed);
    if (problem !== null) {
      throw new ValidationError(`invalid URL: ${problem}`, { field: "url" });
    }
    return trimmed;
  }

  #eventTypes(types: readonly string[]): string[] {
    const unique = [...new Set(types)];
    if (unique.length === 0) {
      throw new ValidationError("select at least one event type", { field: "eventTypes" });
    }
    const unknown = unique.filter(
      (type) =>
        type !== ALL_EVENTS && !(SUBSCRIBABLE_EVENT_TYPES as readonly string[]).includes(type),
    );
    if (unknown.length > 0) {
      throw new ValidationError(`unknown event types: ${unknown.join(", ")}`, {
        field: "eventTypes",
      });
    }
    return unique.includes(ALL_EVENTS) ? [ALL_EVENTS] : unique;
  }

  #eventContext() {
    return { now: () => this.#deps.clock.now(), newId: this.#deps.newId };
  }
}
