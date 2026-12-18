import { describe, expect, it } from "vitest";
import { createTestDatabase } from "../../../../test/helpers/database.js";
import { createEvent } from "../../../domain/events.js";
import { createUlidGenerator } from "../../../domain/ulid.js";
import { PARKED_UNTIL, SqliteOutboxRepository } from "./outbox.js";

function setup() {
  const test = createTestDatabase();
  let n = 0;
  const context = {
    now: () => test.clock.now(),
    newId: createUlidGenerator(
      () => test.clock.now(),
      // decreasing randomness: within one millisecond, later events get smaller ids
      () => new Uint8Array(10).fill(255 - ++n),
    ),
  };
  const event = (message: string) => createEvent("webhook.test", { message }, context);
  return { ...test, event };
}

type Event = ReturnType<ReturnType<typeof setup>["event"]>;

describe("SqliteOutboxRepository", () => {
  it("returns due events in insertion order, even within the same millisecond", () => {
    const { repositories, event } = setup();
    const events = ["first", "second", "third"].map(event);
    expect([...events].sort((x, y) => x.id.localeCompare(y.id))).toEqual([...events].reverse());
    for (const e of events) repositories.outbox.append(e);

    const due = repositories.outbox.findDue(10);

    expect(due.map((entry) => entry.event)).toEqual(events);
    expect(due[0]).toEqual({
      seq: 1,
      event: events[0],
      attempts: 0,
      nextAttemptAt: "2026-12-18T09:00:00.000Z",
      lastError: null,
    });
    expect(repositories.outbox.findDue(2)).toHaveLength(2);
  });

  it("skips processed events and events that are not yet due", () => {
    const { repositories, clock, event } = setup();
    const [a, b, c] = ["a", "b", "c"].map(event) as [Event, Event, Event];
    for (const e of [a, b, c]) repositories.outbox.append(e);

    repositories.outbox.markProcessed(a.id);
    repositories.outbox.markFailed(b.id, "HTTP 503", "2026-12-18T09:05:00.000Z");

    expect(repositories.outbox.findDue(10).map((e) => e.event.id)).toEqual([c.id]);

    clock.advance(5 * 60_000);
    expect(repositories.outbox.findDue(10)).toEqual([
      expect.objectContaining({
        event: b,
        attempts: 1,
        lastError: "HTTP 503",
        nextAttemptAt: "2026-12-18T09:05:00.000Z",
      }),
      expect.objectContaining({ event: c }),
    ]);
  });

  it("clears the last error when an event is finally processed", () => {
    const { repositories, db, event } = setup();
    const e = event("x");
    repositories.outbox.append(e);
    repositories.outbox.markFailed(e.id, "boom", "2026-12-18T09:00:00.000Z");
    repositories.outbox.markProcessed(e.id);

    expect(db.get("SELECT processed_at, last_error, attempts FROM outbox_events")).toEqual({
      processed_at: "2026-12-18T09:00:00.000Z",
      last_error: null,
      attempts: 1,
    });
  });

  it("keeps the reason when an event is given up", () => {
    const { repositories, db, event, clock } = setup();
    const e = event("x");
    repositories.outbox.append(e);
    repositories.outbox.markFailed(e.id, "boom", "2026-12-18T09:00:00.000Z");
    clock.advance(1000);

    repositories.outbox.markGivenUp(e.id, "gave up after 2 attempts: boom");

    expect(repositories.outbox.findDue(10)).toEqual([]);
    expect(db.get("SELECT processed_at, last_error, attempts FROM outbox_events")).toEqual({
      processed_at: "2026-12-18T09:00:01.000Z",
      last_error: "gave up after 2 attempts: boom",
      attempts: 2,
    });
  });

  it("finds stored events, processed or not", () => {
    const { repositories, db, event } = setup();
    const [kept, done, broken] = [event("kept"), event("done"), event("broken")];
    for (const e of [kept, done, broken]) repositories.outbox.append(e);
    repositories.outbox.markProcessed(done.id);
    db.run("UPDATE outbox_events SET payload = '{' WHERE id = :id", { id: broken.id });

    expect(repositories.outbox.findEvent(kept.id)).toEqual(kept);
    expect(repositories.outbox.findEvent(done.id)).toEqual(done);
    expect(repositories.outbox.findEvent(broken.id)).toBeNull();
    expect(repositories.outbox.findEvent("evt_unknown")).toBeNull();
  });

  it("calls the append callback after every append", () => {
    const { db, clock, event } = setup();
    const appended: string[] = [];
    const outbox = new SqliteOutboxRepository(db, clock, () => appended.push("appended"));

    outbox.append(event("a"));
    outbox.append(event("b"));

    expect(appended).toEqual(["appended", "appended"]);
  });

  it("deletes only processed events older than the cutoff", () => {
    const { repositories, clock, event, db } = setup();
    const [old, pending, recent] = ["old", "pending", "recent"].map(event) as [Event, Event, Event];
    for (const e of [old, pending, recent]) repositories.outbox.append(e);
    repositories.outbox.markProcessed(old.id);
    clock.advance(60_000);
    repositories.outbox.markProcessed(recent.id);

    expect(repositories.outbox.deleteProcessedBefore("2026-12-18T09:00:30.000Z")).toBe(1);
    expect(db.all("SELECT id FROM outbox_events ORDER BY seq").map((r) => r["id"])).toEqual([
      pending.id,
      recent.id,
    ]);
  });

  it.each([
    ["a payload that is not valid JSON", () => "{not json", /^corrupt event, parked: invalid JSON/],
    [
      "a payload that is no valid event",
      (e: Event) => JSON.stringify({ ...e, type: "nope" }),
      /^corrupt event, parked: /,
    ],
  ])("parks %s and still delivers the others", (_, payload, error) => {
    const { repositories, db, event } = setup();
    const [bad, good] = [event("bad"), event("good")];
    repositories.outbox.append(bad);
    repositories.outbox.append(good);
    db.run("UPDATE outbox_events SET payload = :payload WHERE id = :id", {
      id: bad.id,
      payload: payload(bad),
    });

    expect(repositories.outbox.findDue(10).map((e) => e.event.id)).toEqual([good.id]);
    expect(repositories.outbox.findDue(10).map((e) => e.event.id)).toEqual([good.id]);

    const parked = db.get(
      "SELECT attempts, last_error, next_attempt_at, processed_at FROM outbox_events WHERE id = :id",
      {
        id: bad.id,
      },
    );
    expect(parked).toMatchObject({
      attempts: 1,
      next_attempt_at: PARKED_UNTIL,
      processed_at: null,
    });
    expect(parked?.["last_error"]).toMatch(error);
  });
});
