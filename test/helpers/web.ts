import type { Hono } from "hono";
import { AuthService, type LoginLimits } from "../../src/application/auth-service.js";
import { DomainService } from "../../src/application/domain-service.js";
import { HostService } from "../../src/application/host-service.js";
import type { WebhookRequest, WebhookResponse } from "../../src/application/ports.js";
import { TwoFactorService } from "../../src/application/two-factor-service.js";
import { UserService } from "../../src/application/user-service.js";
import { WebhookService } from "../../src/application/webhook-service.js";
import type { Role } from "../../src/domain/users.js";
import { createSecretBox } from "../../src/infrastructure/crypto/secret-box.js";
import { tokenService } from "../../src/infrastructure/crypto/tokens.js";
import { createRecoveryCodeHasher, totpAlgorithm } from "../../src/infrastructure/crypto/totp.js";
import { createApp } from "../../src/web/app.js";
import { createAssetRoutes, loadAssets } from "../../src/web/assets.js";
import { createAdminRoutes } from "../../src/web/routes/admin.js";
import { createAuthRoutes } from "../../src/web/routes/auth.js";
import { createManageRoutes } from "../../src/web/routes/manage.js";
import { sessionCookieName } from "../../src/web/session.js";
import { createUi } from "../../src/web/ui.js";
import { createTestDatabase } from "./database.js";
import { fastHasher } from "./hasher.js";
import { createTestLogger } from "./logger.js";

export const ORIGIN = "https://dyndns.example.com";
export const PASSWORD = "correct horse battery staple";
export const SAME_ORIGIN = { origin: ORIGIN, "sec-fetch-site": "same-origin" };

const assets = loadAssets();

/**
 * The whole web UI on an in-memory database, with helpers to sign in and to
 * send form posts like a browser on the same origin.
 */
export async function createWebTest({
  secure = true,
  limits = {} as Partial<LoginLimits>,
  withAppSecret = true,
} = {}) {
  const test = createTestDatabase();
  const { logger, entries } = createTestLogger();
  const secretBox = withAppSecret ? createSecretBox("x".repeat(32)) : null;
  const twoFactor = new TwoFactorService({
    repositories: test.repositories,
    secretBox,
    totp: totpAlgorithm,
    hashRecoveryCode: withAppSecret ? createRecoveryCodeHasher("x".repeat(32)) : null,
    passwordHasher: fastHasher,
    clock: test.clock,
  });
  const auth = new AuthService({
    repositories: test.repositories,
    secondFactor: twoFactor,
    passwordHasher: fastHasher,
    tokens: tokenService,
    clock: test.clock,
    logger,
    sessions: { idleTimeoutMs: 1_800_000, maxAgeMs: 43_200_000 },
    limits,
  });
  let secrets = 0;
  let ids = 0;
  const hosts = new HostService({
    repositories: test.repositories,
    passwordHasher: fastHasher,
    newSecret: () => `Secret${String(++secrets).padStart(26, "0")}`,
    clock: test.clock,
    newId: () => `01JFQ7Z3K2M8X4N6P9R1S${String(++ids).padStart(5, "0")}`,
    secretBox,
  });
  const domains = new DomainService({
    repositories: test.repositories,
    clock: test.clock,
    newId: () => `01JFQ7Z3K2M8X4N6P9R1S${String(++ids).padStart(5, "0")}`,
  });
  const users = new UserService({
    repositories: test.repositories,
    passwordHasher: fastHasher,
    newPassword: () => "Temporary-Password-1",
    clock: test.clock,
    logger,
  });
  const sent: WebhookRequest[] = [];
  const replies: (WebhookResponse | Error)[] = [];
  const webhooks = new WebhookService({
    repositories: test.repositories,
    sender: {
      checkUrl: (url) => (url.startsWith("https://") ? null : "only https in tests"),
      async send(request) {
        sent.push(request);
        const reply = replies.shift() ?? { status: 200, durationMs: 5, excerpt: "ok" };
        if (reply instanceof Error) throw reply;
        return reply;
      },
    },
    secretBox,
    newSecret: () => `whsec_test${++secrets}`,
    clock: test.clock,
    newId: () => `01JFQ7Z3K2M8X4N6P9R1S${String(++ids).padStart(5, "0")}`,
    logger,
  });
  const ui = createUi({
    auth,
    assets,
    origin: ORIGIN,
    trustedProxies: [],
    secureCookies: secure,
    // Tests choose another client address with this header (only here, never in the app).
    getPeerAddress: (c) => c.req.header("x-test-peer") ?? "9.9.9.9",
  });
  const app: Hono = createApp({
    logger,
    routes: [
      createAssetRoutes(assets),
      createAuthRoutes({ auth, ui, secureCookies: secure, sessionMaxAgeMs: 43_200_000 }),
      createManageRoutes({
        ui,
        auth,
        users,
        webhooks,
        twoFactor,
        settings: [{ title: "Service", items: [{ label: "Public URL", value: ORIGIN }] }],
      }),
      createAdminRoutes({ ui, hosts, domains, users, baseUrl: ORIGIN }),
    ],
  });
  const cookieName = sessionCookieName(secure);

  const createUser = async (username: string, role: Role = "admin", mustChangePassword = false) =>
    test.repositories.users.create({
      username,
      email: null,
      passwordHash: await fastHasher.hash(PASSWORD),
      role,
      mustChangePassword,
    });

  const post = (
    path: string,
    fields: Record<string, string>,
    headers: Record<string, string> = {},
  ) =>
    app.request(path, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...SAME_ORIGIN, ...headers },
      body: new URLSearchParams(fields).toString(),
    });

  /** Signs in and returns what a browser would keep: the cookie and the CSRF token. */
  const signIn = async (login = "admin") => {
    const res = await post("/login", { login, password: PASSWORD });
    const token = /=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1] as string;
    const cookie = `${cookieName}=${token}`;
    const csrf = auth.authenticate(token)?.session.csrfToken ?? "";
    const get = (path: string, headers: Record<string, string> = {}) =>
      app.request(path, { headers: { cookie, ...headers } });
    const send = (path: string, fields: Record<string, string> = {}) =>
      post(path, { _csrf: csrf, ...fields }, { cookie });
    return { res, token, cookie, csrf, get, send };
  };

  return {
    ...test,
    app,
    auth,
    hosts,
    domains,
    users,
    webhooks,
    twoFactor,
    /** Requests the fake webhook sender received. */
    sent,
    /** Answers the fake webhook sender gives next. */
    reply: (...next: (WebhookResponse | Error)[]) => replies.push(...next),
    ui,
    assets,
    post,
    signIn,
    createUser,
    entries,
    cookieName,
  };
}
