import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDatabase } from "../../test/helpers/database.js";
import { createTestLogger } from "../../test/helpers/logger.js";
import type { EventHandler } from "../application/ports.js";
import { GIVE_UP_AFTER_MS } from "../application/retry-policy.js";
import { type AnyDomainEvent, createEvent } from "../domain/events.js";
import { createUlidGenerator } from "../domain/ulid.js";
import { createRepositories } from "../infrastructure/db/repositories/index.js";
import { OutboxDispatcher } from "./outbox-dispatcher.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function setup(handlers: EventHandler[], options: { batchSize?: number } = {}) {
  const test = createTestDatabase();
  const { logger, entries } = createTestLogger();
  let n = 0;
  const context = {
    now: () => test.clock.now(),
    newId: createUlidGenerator(
      () => test.clock.now(),
      () => new Uint8Array(10).fill(++n),
    ),
  };
  const event = (message: string) => createEvent("webhook.test", { message }, context);
  const dispatcher = new OutboxDispatcher({
    repositories: test.repositories,
    handlers,
    clock: test.clock,
    logger,
    pollIntervalMs: 1000,
    ...options,
  });
  const row = (id: string) =>
    test.db.get(
      "SELECT attempts, processed_at, next_attempt_at, last_error FROM outbox_events WHERE id = :id",
      { id },
    );
  return { ...test, logger, entries, context, event, dispatcher, row };
}

function recorder(name = "test", fail?: (event: AnyDomainEvent) => unknown) {
  const seen: string[] = [];
  const handler: EventHandler = {
    name,
    async handle(event) {
      seen.push((event.data as { message: string }).message);
      const error = fail?.(event);
      if (error !== undefined) throw error;
    },
  };
  return { handler, seen };
}

describe("OutboxDispatcher", () => {
  it("hands due events to every handler in order and marks them processed", async () => {
    const first = recorder("first");
    const second = recorder("second");
    const { repositories, dispatcher, event, row, entries } = setup([
      first.handler,
      second.handler,
    ]);
    const events = ["a", "b", "c"].map(event);
    for (const e of events) repositories.outbox.append(e);

    dispatcher.notify();
    await vi.advanceTimersByTimeAsync(0);

    expect(first.seen).toEqual(["a", "b", "c"]);
    expect(second.seen).toEqual(["a", "b", "c"]);
    expect(row(events[0]?.id as string)).toMatchObject({
      processed_at: "2026-12-18T09:00:00.000Z",
      attempts: 0,
    });
    expect(entries).toContainEqual(
      expect.objectContaining({ level: "debug", msg: "event processed", type: "webhook.test" }),
    );
  });

  it("works through more events than fit into one batch", async () => {
    const { handler, seen } = recorder();
    const { repositories, dispatcher, event } = setup([handler], { batchSize: 2 });
    for (const message of ["a", "b", "c", "d", "e"]) repositories.outbox.append(event(message));

    dispatcher.notify();
    await vi.advanceTimersByTimeAsync(0);

    expect(seen).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("starts work only after the transaction that appended the event", async () => {
    const { handler, seen } = recorder();
    const { db, clock, event, logger } = setup([handler]);
    let dispatcher: OutboxDispatcher | undefined;
    const repositories = createRepositories(db, clock, {
      onEventAppended: () => dispatcher?.notify(),
    });
    dispatcher = new OutboxDispatcher({ repositories, handlers: [handler], clock, logger });

    expect(() =>
      repositories.transaction(() => {
        repositories.outbox.append(event("rolled back"));
        throw new Error("validation failed");
      }),
    ).toThrow("validation failed");
    repositories.transaction(() => repositories.outbox.append(event("committed")));
    await vi.advanceTimersByTimeAsync(0);

    expect(seen).toEqual(["committed"]);
  });

  it("runs again when notified while busy", async () => {
    let release: () => void = () => {};
    const seen: string[] = [];
    const handler: EventHandler = {
      name: "slow",
      async handle(e) {
        const message = (e.data as { message: string }).message;
        seen.push(message);
        if (message === "first") await new Promise<void>((resolve) => (release = resolve));
      },
    };
    const { repositories, dispatcher, event } = setup([handler]);
    repositories.outbox.append(event("first"));
    dispatcher.notify();
    await vi.advanceTimersByTimeAsync(0);

    repositories.outbox.append(event("second"));
    dispatcher.notify();
    dispatcher.notify();
    release();
    await vi.advanceTimersByTimeAsync(0);

    expect(seen).toEqual(["first", "second"]);
  });

  it("checks for due events on start and then periodically", async () => {
    const { handler, seen } = recorder();
    const { repositories, dispatcher, event, clock } = setup([handler]);
    repositories.outbox.append(event("waiting"));

    dispatcher.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(["waiting"]);

    const later = event("later");
    repositories.outbox.append(later);
    repositories.outbox.markFailed(later.id, "x", "2026-12-18T09:00:10.000Z");
    clock.advance(10_000);
    await vi.advanceTimersByTimeAsync(1001); // the work starts in the turn after the timer
    expect(seen).toEqual(["waiting", "later"]);

    await dispatcher.stop();
  });

  it("polls every five seconds by default", async () => {
    const { handler, seen } = recorder();
    const { repositories, clock, logger, event } = setup([]);
    const dispatcher = new OutboxDispatcher({ repositories, handlers: [handler], clock, logger });
    dispatcher.start();
    await vi.advanceTimersByTimeAsync(1);

    repositories.outbox.append(event("x"));
    await vi.advanceTimersByTimeAsync(4998);
    expect(seen).toEqual([]);
    await vi.advanceTimersByTimeAsync(2);
    expect(seen).toEqual(["x"]);

    await dispatcher.stop();
  });

  it("schedules a retry with the error of every failing handler", async () => {
    const ok = recorder("ok");
    const dns = recorder("dns", () => new Error("HTTP 503"));
    const hooks = recorder("webhooks", () => "timeout");
    const { repositories, dispatcher, event, row, entries } = setup([
      ok.handler,
      dns.handler,
      hooks.handler,
    ]);
    const e = event("x");
    repositories.outbox.append(e);

    dispatcher.notify();
    await vi.advanceTimersByTimeAsync(0);

    expect(row(e.id)).toEqual({
      attempts: 1,
      processed_at: null,
      next_attempt_at: "2026-12-18T09:00:10.000Z",
      last_error: "dns: HTTP 503; webhooks: timeout",
    });
    expect(entries).toContainEqual(
      expect.objectContaining({
        level: "warn",
        msg: "event failed, will retry",
        attempts: 1,
        nextAttemptAt: "2026-12-18T09:00:10.000Z",
      }),
    );
  });

  it("waits as long as a handler's error asks for", async () => {
    const failures: unknown[] = [
      Object.assign(new Error("rate limited"), { retryAfterMs: 120_000 }),
      Object.assign(new Error("shorter"), { retryAfterMs: 60_000 }),
      Object.assign(new Error("odd"), { retryAfterMs: "soon" }),
      null,
    ];
    const handlers = failures.map(
      (failure, i) => recorder(`h${i}`, () => failure ?? "null").handler,
    );
    handlers.push({
      name: "throws null",
      handle: async () => {
        throw null;
      },
    });
    const { repositories, dispatcher, event, row } = setup(handlers);
    const e = event("x");
    repositories.outbox.append(e);

    dispatcher.notify();
    await vi.advanceTimersByTimeAsync(0);

    expect(row(e.id)).toMatchObject({
      next_attempt_at: "2026-12-18T09:02:00.000Z",
      last_error: "h0: rate limited; h1: shorter; h2: odd; h3: null; throws null: null",
    });
  });

  it("gives up after 24 hours and records the handlers' follow-up events", async () => {
    const failing: EventHandler = {
      name: "dns",
      handle: async () => {
        throw new Error("HTTP 401");
      },
      giveUp: (_event, error, attempts) => [
        createEvent(
          "sync.failed",
          {
            fqdn: "home.example.com",
            recordType: "A",
            provider: "hetzner",
            error: (error as Error).message,
            attempts,
          },
          { now: () => 0, newId: () => "01JFQ7Z3K2M8X4N6P9R1S5T7V0" },
        ),
      ],
    };
    const plain = recorder("webhooks", () => new Error("down"));
    const { repositories, dispatcher, event, row, clock, entries, db } = setup([
      failing,
      plain.handler,
    ]);
    const e = event("x");
    repositories.outbox.append(e);
    repositories.outbox.markFailed(e.id, "earlier", "2026-12-18T09:00:00.000Z");
    clock.advance(GIVE_UP_AFTER_MS);

    dispatcher.notify();
    await vi.advanceTimersByTimeAsync(0);

    expect(row(e.id)).toMatchObject({
      attempts: 2,
      processed_at: "2026-12-19T09:00:00.000Z",
      last_error: "gave up after 2 attempts: dns: HTTP 401; webhooks: down",
    });
    const followUp = db.get("SELECT type, payload FROM outbox_events WHERE type = 'sync.failed'");
    expect(JSON.parse(followUp?.["payload"] as string).data).toEqual({
      fqdn: "home.example.com",
      recordType: "A",
      provider: "hetzner",
      error: "HTTP 401",
      attempts: 2,
    });
    expect(entries).toContainEqual(
      expect.objectContaining({ level: "error", msg: "event given up", attempts: 2 }),
    );
  });

  it("logs unexpected errors and keeps running", async () => {
    const { handler, seen } = recorder();
    const { repositories, dispatcher, event, entries } = setup([handler]);
    const findDue = repositories.outbox.findDue.bind(repositories.outbox);
    repositories.outbox.findDue = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error("database is locked");
      })
      .mockImplementation(findDue);
    repositories.outbox.append(event("x"));

    dispatcher.notify();
    await vi.advanceTimersByTimeAsync(0);
    expect(entries).toContainEqual(
      expect.objectContaining({ level: "error", msg: "outbox dispatch failed" }),
    );

    dispatcher.notify();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(["x"]);
  });

  it("aborts running handlers on stop and leaves their events for the next start", async () => {
    let signal: AbortSignal | undefined;
    const handler: EventHandler = {
      name: "dns",
      handle: (_event, s) =>
        new Promise((_resolve, reject) => {
          signal = s;
          s.addEventListener("abort", () => reject(s.reason));
        }),
    };
    const { repositories, dispatcher, event, row } = setup([handler]);
    const [first, second] = [event("first"), event("second")];
    repositories.outbox.append(first);
    repositories.outbox.append(second);
    dispatcher.start();
    await vi.advanceTimersByTimeAsync(0);

    await dispatcher.stop();

    expect(signal?.aborted).toBe(true);
    expect(row(first.id)).toMatchObject({ attempts: 0, processed_at: null, last_error: null });
    expect(row(second.id)).toMatchObject({ attempts: 0, processed_at: null });

    dispatcher.notify();
    await vi.advanceTimersByTimeAsync(5000);
    expect(row(first.id)).toMatchObject({ attempts: 0 });
  });

  it("stops between two events", async () => {
    const seen: string[] = [];
    let stopping: Promise<void> | undefined;
    const handler: EventHandler = {
      name: "test",
      async handle(e) {
        seen.push((e.data as { message: string }).message);
        stopping = dispatcher.stop();
      },
    };
    const { repositories, dispatcher, event } = setup([handler]);
    repositories.outbox.append(event("first"));
    repositories.outbox.append(event("second"));

    dispatcher.notify();
    await vi.advanceTimersByTimeAsync(0);
    await stopping;

    expect(seen).toEqual(["first"]);
  });

  it("stops at once when idle", async () => {
    const { dispatcher } = setup([]);

    await expect(dispatcher.stop()).resolves.toBeUndefined();
  });
});
