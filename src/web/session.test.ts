import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { createTestDatabase } from "../../test/helpers/database.js";
import { fastHasher } from "../../test/helpers/hasher.js";
import { createTestLogger } from "../../test/helpers/logger.js";
import { AuthService } from "../application/auth-service.js";
import { tokenService } from "../infrastructure/crypto/tokens.js";
import { csrfProtection, sessionCookieName, sessionMiddleware, type WebEnv } from "./session.js";

const ORIGIN = "https://dyndns.example.com";

function setup() {
  const test = createTestDatabase();
  const auth = new AuthService({
    repositories: test.repositories,
    passwordHasher: fastHasher,
    tokens: tokenService,
    clock: test.clock,
    logger: createTestLogger().logger,
    sessions: { idleTimeoutMs: 60_000, maxAgeMs: 120_000 },
  });
  const app = new Hono<WebEnv>();
  app.use("*", sessionMiddleware({ auth, trustedProxies: [], secureCookies: true }));
  app.use("*", csrfProtection(ORIGIN));
  app.get("/ip", (c) => c.text(String(c.get("clientIp")?.text ?? "unknown")));
  app.post("/action", (c) => c.text("done"));
  return { ...test, app, auth };
}

describe("csrfProtection", () => {
  it("lets safe methods through without checks", async () => {
    const { app } = setup();

    const res = await app.request("/ip", { headers: { origin: "https://evil.example" } });

    expect(res.status).toBe(200);
  });

  it("rejects a signed-in request without a content type or token header", async () => {
    const { app, auth, repositories } = setup();
    repositories.users.create({
      username: "admin",
      email: null,
      passwordHash: await fastHasher.hash("correct horse battery"),
      role: "admin",
      mustChangePassword: false,
    });
    const login = await auth.login({
      login: "admin",
      password: "correct horse battery",
      ip: null,
      userAgent: null,
    });
    const token = login.ok ? login.token : "";

    const res = await app.request("/action", {
      method: "POST",
      headers: { origin: ORIGIN, cookie: `${sessionCookieName(true)}=${token}` },
    });

    expect(res.status).toBe(403);
  });
});

describe("sessionMiddleware", () => {
  it("reads the peer from the Node.js socket by default", async () => {
    const { app } = setup();

    expect(await (await app.request("/ip")).text()).toBe("unknown");
  });
});
