import { describe, expect, it } from "vitest";
import { createTestDatabase } from "../../../../test/helpers/database.js";
import { MissingReferenceError, NotFoundError } from "../../../application/errors.js";
import { createEvent } from "../../../domain/events.js";

function setup() {
  const test = createTestDatabase();
  const webhook = (name = "n8n") =>
    test.repositories.webhooks.create({
      name,
      url: `https://hooks.example.com/${name}`,
      eventTypes: ["host.ip_changed"],
      active: true,
      secretEnc: "v1.sealed",
    });
  const event = (id = "01JFQ7Z3K2M8X4N6P9R1S5T7V0") => {
    const e = createEvent(
      "webhook.test",
      { message: "x" },
      { now: () => test.clock.now(), newId: () => id },
    );
    test.repositories.outbox.append(e);
    return e;
  };
  return { ...test, webhook, event };
}

describe("SqliteWebhookRepository", () => {
  it("creates, finds, lists, updates and deletes webhooks", () => {
    const { repositories, clock, webhook } = setup();
    const n8n = webhook("n8n");
    const ntfy = webhook("alerts");

    expect(n8n).toEqual({
      id: 1,
      name: "n8n",
      url: "https://hooks.example.com/n8n",
      eventTypes: ["host.ip_changed"],
      active: true,
      secretEnc: "v1.sealed",
      createdAt: "2026-12-18T09:00:00.000Z",
      updatedAt: "2026-12-18T09:00:00.000Z",
    });
    expect(repositories.webhooks.findById(n8n.id)).toEqual(n8n);
    expect(repositories.webhooks.findById(99)).toBeNull();
    expect(repositories.webhooks.list().map((w) => w.name)).toEqual(["alerts", "n8n"]);

    clock.advance(1000);
    expect(
      repositories.webhooks.update(n8n.id, {
        eventTypes: ["*"],
        active: false,
        secretEnc: "v1.new",
      }),
    ).toEqual({
      ...n8n,
      eventTypes: ["*"],
      active: false,
      secretEnc: "v1.new",
      updatedAt: "2026-12-18T09:00:01.000Z",
    });
    expect(
      repositories.webhooks.update(ntfy.id, { name: "ntfy", url: "https://ntfy.sh/x" }),
    ).toMatchObject({
      name: "ntfy",
      url: "https://ntfy.sh/x",
      eventTypes: ["host.ip_changed"],
    });
    expect(() => repositories.webhooks.update(99, { name: "x" })).toThrow(NotFoundError);

    expect(repositories.webhooks.delete(ntfy.id)).toBe(true);
    expect(repositories.webhooks.delete(ntfy.id)).toBe(false);
  });
});

describe("SqliteWebhookDeliveryRepository", () => {
  const failed = {
    status: "failed",
    httpStatus: 503,
    durationMs: 120,
    responseExcerpt: "busy",
    error: null,
  } as const;

  it("numbers the attempts per webhook and event", () => {
    const { repositories, clock, webhook, event } = setup();
    const hook = webhook();
    const other = webhook("other");
    const e = event();

    const first = repositories.webhookDeliveries.append({
      webhookId: hook.id,
      eventId: e.id,
      ...failed,
    });
    clock.advance(10_000);
    const second = repositories.webhookDeliveries.append({
      webhookId: hook.id,
      eventId: e.id,
      status: "delivered",
      httpStatus: 200,
      durationMs: 80,
      responseExcerpt: "ok",
      error: null,
    });
    const elsewhere = repositories.webhookDeliveries.append({
      webhookId: other.id,
      eventId: e.id,
      status: "failed",
      httpStatus: null,
      durationMs: null,
      responseExcerpt: null,
      error: "timed out after 10000 ms",
    });

    expect(first).toEqual({
      id: 1,
      webhookId: hook.id,
      eventId: e.id,
      attempt: 1,
      at: "2026-12-18T09:00:00.000Z",
      ...failed,
    });
    expect(second.attempt).toBe(2);
    expect(elsewhere).toMatchObject({ attempt: 1, error: "timed out after 10000 ms" });
    expect(repositories.webhookDeliveries.listByWebhook(hook.id, 10)).toEqual([second, first]);
    expect(repositories.webhookDeliveries.listByWebhook(hook.id, 1)).toEqual([second]);
  });

  it("reports a webhook or event that no longer exists", () => {
    const { repositories, webhook, event } = setup();
    const hook = webhook();
    const e = event();
    repositories.webhooks.delete(hook.id);

    expect(() =>
      repositories.webhookDeliveries.append({ webhookId: hook.id, eventId: e.id, ...failed }),
    ).toThrow(new MissingReferenceError("the webhook or the event no longer exists"));
  });

  it("goes away with its webhook", () => {
    const { repositories, webhook, event, db } = setup();
    const hook = webhook();
    repositories.webhookDeliveries.append({ webhookId: hook.id, eventId: event().id, ...failed });

    repositories.webhooks.delete(hook.id);

    expect(db.get("SELECT COUNT(*) AS n FROM webhook_deliveries")).toEqual({ n: 0 });
  });
});

describe("SqliteWebhookQueueRepository", () => {
  it("queues each event once per webhook and hands out due items, oldest first", () => {
    const { repositories, clock, webhook, event } = setup();
    const a = webhook("a");
    const b = webhook("b");
    const first = event("01JFQ7Z3K2M8X4N6P9R1S5T7V0");
    clock.advance(1000);
    const second = event("01JFQ7Z3K2M8X4N6P9R1S5T7V1");

    expect(repositories.webhookQueue.enqueue(a.id, second.id)).toBe(true);
    expect(repositories.webhookQueue.enqueue(a.id, first.id)).toBe(true);
    expect(repositories.webhookQueue.enqueue(b.id, first.id)).toBe(true);
    expect(repositories.webhookQueue.enqueue(a.id, first.id)).toBe(false);

    expect(repositories.webhookQueue.find(a.id, first.id)).toEqual({
      webhookId: a.id,
      eventId: first.id,
      state: "pending",
      attempts: 0,
      nextAttemptAt: "2026-12-18T09:00:01.000Z",
      lastError: null,
    });
    expect(repositories.webhookQueue.find(b.id, second.id)).toBeNull();
    expect(
      repositories.webhookQueue.findDue(10).map((item) => `${item.webhookId} ${item.eventId}`),
    ).toEqual([`${a.id} ${second.id}`, `${a.id} ${first.id}`, `${b.id} ${first.id}`]);
    expect(repositories.webhookQueue.findDue(1)).toHaveLength(1);
  });

  it("records delivery, retries and giving up", () => {
    const { repositories, clock, webhook, event } = setup();
    const hook = webhook();
    const [x, y, z] = [
      "01JFQ7Z3K2M8X4N6P9R1S5T7V0",
      "01JFQ7Z3K2M8X4N6P9R1S5T7V1",
      "01JFQ7Z3K2M8X4N6P9R1S5T7V2",
    ].map((id) => event(id).id) as [string, string, string];
    for (const id of [x, y, z]) repositories.webhookQueue.enqueue(hook.id, id);

    repositories.webhookQueue.markDelivered(hook.id, x, 1);
    repositories.webhookQueue.markFailed(hook.id, y, 1, "HTTP 503", "2026-12-18T09:00:10.000Z");
    repositories.webhookQueue.markGivenUp(hook.id, z, 0, "the webhook was deactivated");

    expect(repositories.webhookQueue.find(hook.id, x)).toMatchObject({
      state: "delivered",
      attempts: 1,
    });
    expect(repositories.webhookQueue.find(hook.id, y)).toMatchObject({
      state: "pending",
      attempts: 1,
      lastError: "HTTP 503",
      nextAttemptAt: "2026-12-18T09:00:10.000Z",
    });
    expect(repositories.webhookQueue.find(hook.id, z)).toMatchObject({
      state: "given_up",
      lastError: "the webhook was deactivated",
      nextAttemptAt: "2026-12-18T09:00:00.000Z",
    });
    expect(repositories.webhookQueue.findDue(10)).toEqual([]);
    clock.advance(10_000);
    expect(repositories.webhookQueue.findDue(10).map((item) => item.eventId)).toEqual([y]);
  });

  it("goes away with its webhook or event", () => {
    const { repositories, webhook, event, db } = setup();
    const hook = webhook();
    const other = webhook("other");
    const e = event();
    repositories.webhookQueue.enqueue(hook.id, e.id);
    repositories.webhookQueue.enqueue(other.id, e.id);

    repositories.webhooks.delete(hook.id);
    expect(db.get("SELECT COUNT(*) AS n FROM webhook_queue")).toEqual({ n: 1 });

    db.run("DELETE FROM outbox_events");
    expect(db.get("SELECT COUNT(*) AS n FROM webhook_queue")).toEqual({ n: 0 });
  });
});
