import { describe, expect, it } from "vitest";
import { VerificationGate } from "./verification-gate.js";

/** A check that finishes when `finish` is called. */
function pending<T>(value: T) {
  let finish = () => {};
  const promise = new Promise<T>((resolve) => {
    finish = () => resolve(value);
  });
  return { check: () => promise, finish: () => finish() };
}

describe("VerificationGate", () => {
  it("runs one check per caller and refuses a second one while the first runs", async () => {
    const gate = new VerificationGate();
    const first = pending("a");

    const running = gate.run("caller", first.check);
    expect(await gate.run("caller", async () => "b")).toEqual({ ok: false, reason: "caller_busy" });
    expect(gate.running).toBe(1);
    first.finish();

    expect(await running).toEqual({ ok: true, value: "a" });
    expect(gate.running).toBe(0);
    expect(await gate.run("caller", async () => "c")).toEqual({ ok: true, value: "c" });
  });

  it("refuses everyone when the total is reached", async () => {
    const gate = new VerificationGate({ perKey: 2, total: 3 });
    const [one, two, three] = [pending(1), pending(2), pending(3)];
    const checks = [one, two, three];

    const runs = [gate.run("a", one.check), gate.run("a", two.check), gate.run("b", three.check)];
    expect(await gate.run("c", async () => 4)).toEqual({ ok: false, reason: "server_busy" });
    expect(await gate.run("a", async () => 4)).toEqual({ ok: false, reason: "caller_busy" });
    one.finish();
    await runs[0];
    expect(await gate.run("c", async () => 5)).toEqual({ ok: true, value: 5 });

    for (const check of checks) check.finish();
    await Promise.all(runs);
    expect(gate.running).toBe(0);
  });

  it("takes a different limit for one call", async () => {
    const gate = new VerificationGate({ total: 4 });
    const first = pending(1);

    const running = gate.run("caller", first.check, 2);
    expect(await gate.run("caller", async () => 2, 2)).toEqual({ ok: true, value: 2 });
    expect(await gate.run("caller", async () => 3)).toEqual({ ok: false, reason: "caller_busy" });
    first.finish();
    await running;
  });

  it("frees the slot when a check fails", async () => {
    const gate = new VerificationGate();

    await expect(
      gate.run("caller", async () => {
        throw new Error("hasher failed");
      }),
    ).rejects.toThrow("hasher failed");
    expect(gate.running).toBe(0);
    expect(await gate.run("caller", async () => 1)).toEqual({ ok: true, value: 1 });
  });

  it.each([[{ perKey: 0 }], [{ perKey: 1.5 }], [{ perKey: 4, total: 2 }], [{ total: 0.5 }]])(
    "rejects %j",
    (options) => {
      expect(() => new VerificationGate(options)).toThrow(RangeError);
    },
  );
});
