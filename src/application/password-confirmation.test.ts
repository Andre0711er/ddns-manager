import { describe, expect, it } from "vitest";
import { createFakeClock } from "../../test/helpers/clock.js";
import { fastHasher } from "../../test/helpers/hasher.js";
import type { User } from "../domain/entities.js";
import { PasswordConfirmation } from "./password-confirmation.js";
import { VerificationGate } from "./verification-gate.js";

async function user(): Promise<User> {
  return { id: 7, passwordHash: await fastHasher.hash("correct horse") } as User;
}

describe("PasswordConfirmation", () => {
  it("accepts the right password and rejects a wrong one", async () => {
    const confirmation = new PasswordConfirmation({
      passwordHasher: fastHasher,
      clock: createFakeClock(),
    });
    const alice = await user();

    await expect(confirmation.confirm(alice, "correct horse")).resolves.toBeUndefined();
    await expect(confirmation.confirm(alice, "wrong")).rejects.toMatchObject({
      name: "ValidationError",
      field: "password",
      message: "the password is wrong",
    });
  });

  it("refuses further attempts after too many wrong passwords, until the window ends", async () => {
    const clock = createFakeClock();
    const confirmation = new PasswordConfirmation({
      passwordHasher: fastHasher,
      clock,
      failures: { limit: 2, windowMs: 60_000 },
    });
    const alice = await user();
    await expect(confirmation.confirm(alice, "wrong")).rejects.toThrow("the password is wrong");
    await expect(confirmation.confirm(alice, "wrong")).rejects.toThrow("the password is wrong");

    await expect(confirmation.confirm(alice, "correct horse")).rejects.toThrow(
      "too many attempts, try again later",
    );
    clock.advance(60_000);
    await expect(confirmation.confirm(alice, "correct horse")).resolves.toBeUndefined();
  });

  it("refuses a check while another one of the same user runs", async () => {
    const confirmation = new PasswordConfirmation({
      passwordHasher: fastHasher,
      clock: createFakeClock(),
      verificationGate: new VerificationGate(),
    });
    const alice = await user();

    const [first, second] = await Promise.allSettled([
      confirmation.confirm(alice, "correct horse"),
      confirmation.confirm(alice, "correct horse"),
    ]);

    expect(first.status).toBe("fulfilled");
    expect(second).toMatchObject({
      status: "rejected",
      reason: expect.objectContaining({ message: "too many attempts, try again later" }),
    });
  });
});
