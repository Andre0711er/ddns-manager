import { createPasswordHasher } from "../../src/infrastructure/crypto/password.js";

/** Argon2id with tiny cost parameters, so tests stay fast. Never use these in production. */
export const fastHasher = createPasswordHasher({
  memory: 64,
  passes: 1,
  parallelism: 1,
  tagLength: 32,
  saltLength: 16,
});
