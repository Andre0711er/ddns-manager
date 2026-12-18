import { describe, expect, it } from "vitest";
import { createTestDatabase } from "../../test/helpers/database.js";
import { createTestLogger } from "../../test/helpers/logger.js";
import type { Webhook } from "../domain/entities.js";
import { type AnyDomainEvent, createEvent } from "../domain/events.js";
import { createUlidGenerator } from "../domain/ulid.js";
import { createSecretBox } from "../infrastructure/crypto/secret-box.js";
import { SYSTEM, type UserActor } from "./actor.js";
import { ForbiddenError, NotFoundError, ValidationError, WebhookSendError } from "./errors.js";
import type { WebhookQueueItem, WebhookRequest, WebhookResponse, WebhookSender } from "./ports.js";
import { GIVE_UP_AFTER_MS } from "./retry-policy.js";
import {
  ALL_EVENTS,
  MAX_NAME_LENGTH,
  MAX_URL_LENGTH,
  subscribes,
  WebhookService,
} from "./webhook-service.js";

const OK: WebhookResponse = { status: 200, durationMs: 12, excerpt: "ok" };

function createFakeSender() {
  const sent: WebhookRequest[] = [];
  const replies: (WebhookResponse | Error)[] = [];
  const during: { action?: () => void } = {};
  const sender: WebhookSender = {
    checkUrl: (url) => (url.includes("blocked") ? "blocked target" : null),
    async send(request) {
      sent.push(request);
      during.action?.();
      const reply = replies.shift() ?? OK;
      if (reply instanceof Error) throw reply;
      return reply;
    },
  };
  return {
    sender,
    sent,
    reply: (...next: (WebhookResponse | Error)[]) => replies.push(...next),
    /** Runs while a request is in flight. */
    whileSending: (action: () => void) => {
      during.action = action;
    },
  };
}

function setup({ withSecretBox = true } = {}) {
  const test = createTestDatabase();
  const { logger, entries } = createTestLogger();
  const fake = createFakeSender();
  let secrets = 0;
  const newId = createUlidGenerator(
    () => test.clock.now(),
    (size) => new Uint8Array(size).fill(++secrets),
  );
  const box = createSecretBox("x".repeat(32));
  const wakeUps = { count: 0 };
  const service = new WebhookService({
    repositories: test.repositories,
    sender: fake.sender,
    secretBox: withSecretBox ? box : null,
    newSecret: () => `whsec_secret${++secrets}`,
    clock: test.clock,
    newId,
    logger,
    onQueued: () => {
      wakeUps.count++;
    },
  });
  const context = { now: () => test.clock.now(), newId };
  const ipChanged = (): AnyDomainEvent => {
    const event = createEvent(
      "host.ip_changed",
      {
        fqdn: "home.dyndns.example.com",
        ttl: 60,
        ipv4: { old: null, new: "9.9.9.9" },
        ipv6: { old: null, new: null },
        source: "update-api",
        callerIp: "9.9.9.9",
        userAgent: "curl/8.14.1",
      },
      context,
    );
    test.repositories.outbox.append(event);
    return event;
  };
  const hook = (overrides: Partial<{ name: string; eventTypes: string[]; active: boolean }> = {}) =>
    service.create(SYSTEM, {
      name: overrides.name ?? "n8n",
      url: `https://hooks.example.com/${overrides.name ?? "n8n"}`,
      eventTypes: overrides.eventTypes ?? ["host.ip_changed"],
      ...(overrides.active === undefined ? {} : { active: overrides.active }),
    }).webhook;
  const signal = new AbortController().signal;
  /** Queues `event` for `webhook` and delivers it once. */
  const deliverOnce = async (webhook: Webhook, event: AnyDomainEvent) => {
    test.repositories.webhookQueue.enqueue(webhook.id, event.id);
    await service.deliverQueued(
      test.repositories.webhookQueue.find(webhook.id, event.id) as WebhookQueueItem,
      signal,
    );
    return test.repositories.webhookQueue.find(webhook.id, event.id);
  };
  return {
    ...test,
    ...fake,
    service,
    entries,
    box,
    context,
    ipChanged,
    hook,
    signal,
    wakeUps,
    deliverOnce,
  };
}

describe("WebhookService management", () => {
  it("creates a webhook with an encrypted secret it returns once", () => {
    const { service, box, entries, repositories } = setup();

    const { webhook, secret } = service.create(SYSTEM, {
      name: "  n8n  ",
      url: " https://n8n.example.com/webhook/ddns ",
      eventTypes: ["host.ip_changed", "sync.failed", "host.ip_changed"],
    });

    expect(secret).toMatch(/^whsec_secret\d+$/);
    expect(webhook).toMatchObject({
      name: "n8n",
      url: "https://n8n.example.com/webhook/ddns",
      eventTypes: ["host.ip_changed", "sync.failed"],
      active: true,
    });
    expect(webhook.secretEnc).not.toContain(secret);
    expect(box.open(webhook.secretEnc, "webhook-secret")).toBe(secret);
    expect(service.get(SYSTEM, webhook.id)).toEqual(webhook);
    expect(service.list(SYSTEM)).toEqual([webhook]);
    expect(repositories.webhooks.findById(webhook.id)).toEqual(webhook);
    expect(entries).toContainEqual(
      expect.objectContaining({
        msg: "webhook created",
        webhookId: webhook.id,
        target: "https://n8n.example.com",
      }),
    );
    expect(JSON.stringify(entries)).not.toContain("/webhook/ddns");
  });

  it("collapses a subscription to everything into *", () => {
    const { service } = setup();

    const { webhook } = service.create(SYSTEM, {
      name: "all",
      url: "https://hooks.example.com/all",
      eventTypes: ["sync.failed", ALL_EVENTS],
      active: false,
    });

    expect(webhook).toMatchObject({ eventTypes: ["*"], active: false });
  });

  it.each([
    [{ name: " " }, `the name must have 1 to ${MAX_NAME_LENGTH} characters`],
    [{ name: "x".repeat(MAX_NAME_LENGTH + 1) }, "the name must have 1 to 100 characters"],
    [
      { url: `https://hooks.example.com/${"x".repeat(MAX_URL_LENGTH)}` },
      `the URL must not be longer than ${MAX_URL_LENGTH} characters`,
    ],
    [{ url: "https://blocked.example.com/" }, "invalid URL: blocked target"],
    [{ eventTypes: [] }, "select at least one event type"],
    [
      { eventTypes: ["host.ip_changed", "webhook.test", "nope"] },
      "unknown event types: webhook.test, nope",
    ],
  ])("rejects %j", (input, message) => {
    const { service } = setup();

    expect(() =>
      service.create(SYSTEM, {
        name: "n8n",
        url: "https://hooks.example.com/",
        eventTypes: ["host.ip_changed"],
        ...input,
      }),
    ).toThrow(expect.objectContaining({ name: "ValidationError", message }));
    expect(service.list(SYSTEM)).toEqual([]);
  });

  it("refuses to manage secrets without DDNS_APP_SECRET", () => {
    const { service, repositories } = setup({ withSecretBox: false });
    const message = "webhooks need DDNS_APP_SECRET to be set";

    expect(() =>
      service.create(SYSTEM, { name: "n8n", url: "https://hooks.example.com/", eventTypes: ["*"] }),
    ).toThrow(new ValidationError(message));

    const existing = repositories.webhooks.create({
      name: "old",
      url: "https://hooks.example.com/",
      eventTypes: ["*"],
      active: true,
      secretEnc: "v1.x.y",
    });
    expect(() => service.rotateSecret(SYSTEM, existing.id)).toThrow(message);
  });

  it("updates the given fields with the same validation", () => {
    const { service, hook, clock } = setup();
    const webhook = hook();
    clock.advance(1000);

    expect(service.update(SYSTEM, webhook.id, { active: false })).toMatchObject({
      active: false,
      name: "n8n",
      eventTypes: ["host.ip_changed"],
    });
    expect(
      service.update(SYSTEM, webhook.id, {
        name: " renamed ",
        url: "https://hooks.example.com/new",
        eventTypes: ["*"],
      }),
    ).toMatchObject({
      name: "renamed",
      url: "https://hooks.example.com/new",
      eventTypes: ["*"],
      secretEnc: webhook.secretEnc,
    });
    expect(() => service.update(SYSTEM, webhook.id, { url: "https://blocked/" })).toThrow(
      ValidationError,
    );
    expect(() => service.update(SYSTEM, 99, { active: true })).toThrow(
      new NotFoundError("webhook 99 does not exist"),
    );
  });

  it("rotates the secret", () => {
    const { service, hook, box } = setup();
    const webhook = hook();

    const secret = service.rotateSecret(SYSTEM, webhook.id);

    expect(box.open(service.get(SYSTEM, webhook.id).secretEnc, "webhook-secret")).toBe(secret);
    expect(service.get(SYSTEM, webhook.id).secretEnc).not.toBe(webhook.secretEnc);
    expect(() => service.rotateSecret(SYSTEM, 99)).toThrow(NotFoundError);
  });

  it("deletes webhooks", () => {
    const { service, hook } = setup();
    const webhook = hook();

    expect(service.delete(SYSTEM, webhook.id)).toBe(true);
    expect(service.delete(SYSTEM, webhook.id)).toBe(false);
    expect(() => service.get(SYSTEM, webhook.id)).toThrow(NotFoundError);
  });
});

describe("subscribes", () => {
  const webhook = (eventTypes: string[], active = true) =>
    ({ eventTypes, active }) as unknown as Webhook;

  it("matches active webhooks by event type or *", () => {
    expect(subscribes(webhook(["host.ip_changed"]), "host.ip_changed")).toBe(true);
    expect(subscribes(webhook(["host.ip_changed"]), "sync.failed")).toBe(false);
    expect(subscribes(webhook(["*"]), "dns.drift_detected")).toBe(true);
    expect(subscribes(webhook(["*"], false), "host.ip_changed")).toBe(false);
  });

  it("never matches test events", () => {
    expect(subscribes(webhook(["*"]), "webhook.test")).toBe(false);
  });
});

describe("WebhookService.handler", () => {
  it("queues the event for every subscribed endpoint and wakes the worker once", async () => {
    const { service, hook, ipChanged, sent, repositories, wakeUps, signal } = setup();
    const n8n = hook({ name: "n8n" });
    const all = hook({ name: "all", eventTypes: ["*"] });
    const inactive = hook({ name: "inactive", active: false });
    const other = hook({ name: "other", eventTypes: ["sync.failed"] });
    const event = ipChanged();

    await service.handler().handle(event, signal);
    await service.handler().handle(event, signal); // a retry of the outbox event

    expect(service.handler().name).toBe("webhooks");
    expect(sent).toEqual([]);
    expect(wakeUps.count).toBe(1);
    expect(
      repositories.webhookQueue
        .findDue(10)
        .map((item) => item.webhookId)
        .sort(),
    ).toEqual([n8n.id, all.id].sort());
    expect(repositories.webhookQueue.find(inactive.id, event.id)).toBeNull();
    expect(repositories.webhookQueue.find(other.id, event.id)).toBeNull();
  });

  it("skips endpoints created after the event and test events", async () => {
    const { service, hook, ipChanged, repositories, clock, context, signal, wakeUps } = setup();
    const event = ipChanged();
    clock.advance(1);
    hook({ eventTypes: ["*"] });

    await service.handler().handle(event, signal);
    await service.handler().handle(createEvent("webhook.test", { message: "hi" }, context), signal);

    expect(repositories.webhookQueue.findDue(10)).toEqual([]);
    expect(wakeUps.count).toBe(0);
  });

  it("works without a wake-up callback", async () => {
    const test = createTestDatabase();
    const service = new WebhookService({
      repositories: test.repositories,
      sender: createFakeSender().sender,
      secretBox: createSecretBox("x".repeat(32)),
      newSecret: () => "whsec_c2VjcmV0",
      clock: test.clock,
      newId: () => "01JFQ7Z3K2M8X4N6P9R1S5T7V0",
      logger: createTestLogger().logger,
    });
    service.create(SYSTEM, { name: "all", url: "https://hooks.example.com/", eventTypes: ["*"] });
    const event = createEvent(
      "sync.failed",
      {
        fqdn: "home.example.com",
        recordType: "A",
        provider: "hetzner",
        error: "x",
        attempts: 1,
      },
      { now: () => test.clock.now(), newId: () => "01JFQ7Z3K2M8X4N6P9R1S5T7V1" },
    );
    test.repositories.outbox.append(event);

    await service.handler().handle(event, new AbortController().signal);

    expect(test.repositories.webhookQueue.findDue(10)).toHaveLength(1);
  });
});

describe("WebhookService.deliverQueued", () => {
  it("delivers the signed event and logs the delivery", async () => {
    const { service, hook, ipChanged, sent, box, entries, deliverOnce } = setup();
    const webhook = hook();
    const event = ipChanged();

    const item = await deliverOnce(webhook, event);

    expect(item).toMatchObject({ state: "delivered", attempts: 1 });
    expect(sent).toEqual([
      {
        url: "https://hooks.example.com/n8n",
        messageId: event.id,
        body: JSON.stringify(event),
        secret: box.open(webhook.secretEnc, "webhook-secret"),
      },
    ]);
    expect(service.deliveries(SYSTEM, webhook.id, 10)).toEqual([
      expect.objectContaining({
        eventId: event.id,
        attempt: 1,
        status: "delivered",
        httpStatus: 200,
        durationMs: 12,
        responseExcerpt: "ok",
        error: null,
      }),
    ]);
    expect(entries).toContainEqual(
      expect.objectContaining({ msg: "webhook delivered", webhookId: webhook.id, status: 200 }),
    );
  });

  it("schedules retries, honoring a longer Retry-After", async () => {
    const { service, hook, ipChanged, reply, deliverOnce, repositories, signal, entries } = setup();
    const webhook = hook();
    const event = ipChanged();
    reply({ status: 429, durationMs: 3, excerpt: "slow down", retryAfterMs: 30_000 });

    expect(await deliverOnce(webhook, event)).toMatchObject({
      state: "pending",
      attempts: 1,
      lastError: "HTTP 429",
      nextAttemptAt: "2026-12-18T09:00:30.000Z",
    });
    expect(entries).toContainEqual(
      expect.objectContaining({ level: "warn", msg: "webhook delivery failed", status: 429 }),
    );

    reply(new WebhookSendError("timed out after 10000 ms"));
    await service.deliverQueued(
      repositories.webhookQueue.find(webhook.id, event.id) as WebhookQueueItem,
      signal,
    );
    expect(repositories.webhookQueue.find(webhook.id, event.id)).toMatchObject({
      attempts: 2,
      lastError: "timed out after 10000 ms",
      nextAttemptAt: "2026-12-18T09:00:30.000Z",
    });
    expect(service.deliveries(SYSTEM, webhook.id, 10).map((d) => [d.attempt, d.error])).toEqual([
      [2, "timed out after 10000 ms"],
      [1, null],
    ]);
  });

  it("gives up 24 hours after the event", async () => {
    const { hook, ipChanged, reply, deliverOnce, clock, entries } = setup();
    const webhook = hook();
    const event = ipChanged();
    clock.advance(GIVE_UP_AFTER_MS);
    reply({ status: 500, durationMs: 3, excerpt: "" });

    expect(await deliverOnce(webhook, event)).toMatchObject({
      state: "given_up",
      attempts: 1,
      lastError: "gave up after 1 attempts: HTTP 500",
    });
    expect(entries).toContainEqual(
      expect.objectContaining({
        level: "warn",
        msg: "webhook delivery given up",
        webhookId: webhook.id,
      }),
    );
  });

  it("gives up without sending for an inactive webhook or a vanished event", async () => {
    const { service, hook, ipChanged, deliverOnce, sent, signal } = setup();
    const webhook = hook();
    const event = ipChanged();
    service.update(SYSTEM, webhook.id, { active: false });

    expect(await deliverOnce(webhook, event)).toMatchObject({
      state: "given_up",
      attempts: 0,
      lastError: "the webhook was deactivated",
    });

    await service.deliverQueued(
      {
        webhookId: webhook.id,
        eventId: "evt_gone",
        state: "pending",
        attempts: 0,
        nextAttemptAt: "",
        lastError: null,
      },
      signal,
    );
    await service.deliverQueued(
      {
        webhookId: 99,
        eventId: event.id,
        state: "pending",
        attempts: 0,
        nextAttemptAt: "",
        lastError: null,
      },
      signal,
    );
    expect(sent).toEqual([]);
  });

  it.each([
    ["an answer", undefined],
    ["a timeout", new WebhookSendError("timed out after 10000 ms")],
  ])("copes with a webhook deleted while waiting for %s", async (_, failure) => {
    const { hook, ipChanged, reply, deliverOnce, whileSending, repositories, entries } = setup();
    const webhook = hook();
    whileSending(() => repositories.webhooks.delete(webhook.id));
    if (failure !== undefined) reply(failure);

    expect(await deliverOnce(webhook, ipChanged())).toBeNull();
    expect(entries.some((e) => e.msg === "webhook delivery failed")).toBe(false);
  });

  it("passes unexpected database errors of the delivery log on", async () => {
    const { hook, ipChanged, deliverOnce, repositories } = setup();
    const webhook = hook();
    repositories.webhookDeliveries.append = () => {
      throw new Error("disk I/O error");
    };

    await expect(deliverOnce(webhook, ipChanged())).rejects.toThrow("disk I/O error");
  });

  it("records a failure when the secret cannot be decrypted", async () => {
    const { hook, ipChanged, repositories, sent, deliverOnce } = setup();
    const webhook = hook();
    repositories.webhooks.update(webhook.id, { secretEnc: "v1.broken.data" });

    expect(await deliverOnce(webhook, ipChanged())).toMatchObject({
      state: "pending",
      lastError: "cannot decrypt the signing secret (was DDNS_APP_SECRET changed?)",
    });
    expect(sent).toEqual([]);
  });

  it("records a failure when DDNS_APP_SECRET is missing", async () => {
    const { repositories, ipChanged, deliverOnce } = setup({ withSecretBox: false });
    const webhook = repositories.webhooks.create({
      name: "old",
      url: "https://hooks.example.com/",
      eventTypes: ["*"],
      active: true,
      secretEnc: "v1.x.y",
    });

    expect(await deliverOnce(webhook, ipChanged())).toMatchObject({
      lastError: "webhooks need DDNS_APP_SECRET to be set",
    });
  });

  it("passes other errors such as an abort on without recording anything", async () => {
    const { service, hook, ipChanged, reply, deliverOnce, repositories } = setup();
    const webhook = hook();
    const event = ipChanged();
    const reason = new Error("webhook delivery stopped");
    reply(reason);

    await expect(deliverOnce(webhook, event)).rejects.toBe(reason);
    expect(service.deliveries(SYSTEM, webhook.id, 10)).toEqual([]);
    expect(repositories.webhookQueue.find(webhook.id, event.id)).toMatchObject({
      state: "pending",
      attempts: 0,
    });
  });
});

describe("WebhookService.sendTest and redeliver", () => {
  it("sends a test event to one endpoint, even an inactive one", async () => {
    const { service, hook, sent, repositories } = setup();
    const webhook = hook({ active: false });
    hook({ name: "other", eventTypes: ["*"] });

    const delivery = await service.sendTest(SYSTEM, webhook.id);

    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]?.body as string)).toMatchObject({
      type: "webhook.test",
      data: { message: 'Test event from ddns-manager for "n8n"' },
    });
    expect(delivery).toMatchObject({ webhookId: webhook.id, status: "delivered", attempt: 1 });
    expect(repositories.outbox.findDue(10)).toEqual([]);
    expect(repositories.outbox.findEvent(delivery.eventId)?.type).toBe("webhook.test");
    await expect(service.sendTest(SYSTEM, 99)).rejects.toThrow(NotFoundError);
  });

  it("redelivers a stored event", async () => {
    const { service, hook, ipChanged, sent, signal, deliverOnce } = setup();
    const webhook = hook();
    const event = ipChanged();
    await deliverOnce(webhook, event);

    const delivery = await service.redeliver(SYSTEM, webhook.id, event.id, signal);

    expect(sent.map((r) => r.messageId)).toEqual([event.id, event.id]);
    expect(delivery).toMatchObject({ attempt: 2, status: "delivered" });
    await expect(service.redeliver(SYSTEM, webhook.id, "evt_gone")).rejects.toThrow(
      new NotFoundError("event evt_gone does not exist (any more)"),
    );
    await expect(service.redeliver(SYSTEM, 99, event.id)).rejects.toThrow(NotFoundError);
  });

  it("reports a webhook deleted during a test delivery", async () => {
    const { service, hook, whileSending, repositories } = setup();
    const webhook = hook();
    whileSending(() => repositories.webhooks.delete(webhook.id));

    await expect(service.sendTest(SYSTEM, webhook.id)).rejects.toThrow(
      new NotFoundError(`webhook ${webhook.id} was deleted during the delivery`),
    );
  });
});

describe("WebhookService authorization and audit", () => {
  it("is for administrators only", async () => {
    const { service, hook } = setup();
    const webhook = hook();
    const user: UserActor = { kind: "user", userId: 1, username: "u", role: "user", ip: null };
    const input = { name: "x", url: "https://hooks.example.com/", eventTypes: ["*"] };

    expect(() => service.list(user)).toThrow(ForbiddenError);
    expect(() => service.get(user, webhook.id)).toThrow(ForbiddenError);
    expect(() => service.create(user, input)).toThrow(ForbiddenError);
    expect(() => service.update(user, webhook.id, { active: false })).toThrow(ForbiddenError);
    expect(() => service.rotateSecret(user, webhook.id)).toThrow(ForbiddenError);
    expect(() => service.delete(user, webhook.id)).toThrow(ForbiddenError);
    expect(() => service.deliveries(user, webhook.id, 10)).toThrow(ForbiddenError);
    await expect(service.sendTest(user, webhook.id)).rejects.toThrow(ForbiddenError);
    await expect(service.redeliver(user, webhook.id, "evt_x")).rejects.toThrow(ForbiddenError);
  });

  it("records changes without secrets, paths or queries", () => {
    const { service, repositories } = setup();
    const admin = repositories.users.create({
      username: "admin",
      email: null,
      passwordHash: "$x",
      role: "admin",
      mustChangePassword: false,
    });
    const actor: UserActor = {
      kind: "user",
      userId: admin.id,
      username: "admin",
      role: "admin",
      ip: "9.9.9.9",
    };

    const { webhook, secret } = service.create(actor, {
      name: "n8n",
      url: "https://n8n.example.com/webhook/secret-token?key=abc",
      eventTypes: ["host.ip_changed"],
    });
    service.update(actor, webhook.id, { name: "n8n", active: true });
    service.update(actor, webhook.id, {
      name: "renamed",
      url: "https://n8n.example.com/webhook/other-token",
      eventTypes: ["*"],
    });
    service.rotateSecret(actor, webhook.id);
    expect(service.delete(actor, webhook.id)).toBe(true);
    expect(service.delete(actor, webhook.id)).toBe(false);

    const entries = repositories.auditLog.list({ limit: 10 }).reverse();
    expect(entries.map((e) => [e.action, e.userId, e.ip])).toEqual([
      ["webhook.created", admin.id, "9.9.9.9"],
      ["webhook.updated", admin.id, "9.9.9.9"],
      ["webhook.secret_rotated", admin.id, "9.9.9.9"],
      ["webhook.deleted", admin.id, "9.9.9.9"],
    ]);
    expect(entries[0]?.diff).toEqual({
      name: "n8n",
      target: "https://n8n.example.com",
      eventTypes: ["host.ip_changed"],
      active: true,
    });
    expect(entries[1]?.diff).toEqual({
      name: { old: "n8n", new: "renamed" },
      eventTypes: { old: "host.ip_changed", new: "*" },
      url: { old: "https://n8n.example.com", new: "https://n8n.example.com" },
    });
    const text = JSON.stringify(entries);
    expect(text).not.toContain("secret-token");
    expect(text).not.toContain("other-token");
    expect(text).not.toContain(secret);
  });
});

describe("WebhookService.canStoreSecrets", () => {
  it("tells whether DDNS_APP_SECRET is set", () => {
    expect(setup().service.canStoreSecrets).toBe(true);
    expect(setup({ withSecretBox: false }).service.canStoreSecrets).toBe(false);
  });
});
