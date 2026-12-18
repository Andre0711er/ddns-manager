import { describe, expect, it } from "vitest";
import { createTestDatabase } from "../../../test/helpers/database.js";
import { fastHasher } from "../../../test/helpers/hasher.js";
import { createTestLogger } from "../../../test/helpers/logger.js";
import { AuthService, type LoginLimits } from "../../application/auth-service.js";
import { tokenService } from "../../infrastructure/crypto/tokens.js";
import { createApp } from "../app.js";
import { createAuthRoutes, MAX_FORM_BYTES } from "./auth.js";

const ORIGIN = "https://dyndns.example.com";
const PASSWORD = "correct horse battery staple";
const SAME_ORIGIN = { origin: ORIGIN, "sec-fetch-site": "same-origin" };

async function setup({
  secure = true,
  mustChangePassword = false,
  limits = {} as Partial<LoginLimits>,
} = {}) {
  const test = createTestDatabase();
  const { logger, entries } = createTestLogger();
  const auth = new AuthService({
    repositories: test.repositories,
    passwordHasher: fastHasher,
    tokens: tokenService,
    clock: test.clock,
    logger,
    sessions: { idleTimeoutMs: 1_800_000, maxAgeMs: 43_200_000 },
    limits,
  });
  const user = test.repositories.users.create({
    username: "admin",
    email: null,
    passwordHash: await fastHasher.hash(PASSWORD),
    role: "admin",
    mustChangePassword,
  });
  const app = createApp({
    logger,
    routes: [
      createAuthRoutes({
        auth,
        origin: ORIGIN,
        trustedProxies: [],
        secureCookies: secure,
        sessionMaxAgeMs: 43_200_000,
        getPeerAddress: () => "9.9.9.9",
      }),
    ],
  });
  const cookieName = secure ? "__Host-session" : "ddns_session";

  const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
  const post = (
    path: string,
    fields: Record<string, string>,
    headers: Record<string, string> = {},
  ) =>
    app.request(path, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...SAME_ORIGIN, ...headers },
      body: form(fields),
    });
  const signIn = async () => {
    const res = await post("/login", { login: "admin", password: PASSWORD });
    const token = /=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1] as string;
    const cookie = `${cookieName}=${token}`;
    const csrf = (auth.authenticate(token)?.session.csrfToken ?? "") as string;
    return { res, token, cookie, csrf };
  };
  return { ...test, app, auth, user, post, signIn, entries, cookieName };
}

describe("sign-in pages", () => {
  it("sends visitors to the login form", async () => {
    const { app } = await setup();

    const home = await app.request("/");
    expect([home.status, home.headers.get("location")]).toEqual([303, "/login"]);

    const login = await app.request("/login");
    expect(login.status).toBe(200);
    expect(login.headers.get("cache-control")).toBe("no-store");
    expect(login.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(await login.text()).toContain('<form method="post" action="/login">');
  });

  it("signs in with a secure session cookie and shows the start page", async () => {
    const { app, signIn } = await setup();

    const { res, cookie } = await signIn();

    expect([res.status, res.headers.get("location")]).toEqual([303, "/"]);
    expect(res.headers.get("set-cookie")).toMatch(
      /^__Host-session=[\w-]{43}; Max-Age=43200; Path=\/; HttpOnly; Secure; SameSite=Lax$/,
    );
    const home = await app.request("/", { headers: { cookie } });
    expect(await home.text()).toContain("Signed in as <strong>admin</strong> (admin).");
    const login = await app.request("/login", { headers: { cookie } });
    expect([login.status, login.headers.get("location")]).toEqual([303, "/"]);
  });

  it("uses a plain cookie without HTTPS", async () => {
    const { signIn } = await setup({ secure: false });

    const { res } = await signIn();

    expect(res.headers.get("set-cookie")).toMatch(
      /^ddns_session=[\w-]{43}; Max-Age=43200; Path=\/; HttpOnly; SameSite=Lax$/,
    );
  });

  it("answers a failed login with one message for every reason and keeps the name", async () => {
    const { post } = await setup();

    const res = await post("/login", { login: "<admin>", password: "wrong" });

    expect(res.status).toBe(401);
    const body = await res.text();
    expect(body).toContain("Invalid username or password.");
    expect(body).toContain('value="&lt;admin&gt;"');
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("answers too many attempts with 429 and Retry-After", async () => {
    const { post } = await setup({ limits: { addressFailures: { limit: 1, windowMs: 60_000 } } });
    await post("/login", { login: "admin", password: "wrong" });

    const res = await post("/login", { login: "admin", password: PASSWORD });

    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(await res.text()).toContain("Too many attempts. Please try again later.");
  });

  it("refuses form bodies above the limit before reading them", async () => {
    const { post } = await setup();

    const res = await post("/login", { login: "admin", password: "x".repeat(MAX_FORM_BYTES) });

    expect(res.status).toBe(413);
  });

  it("treats missing form fields as empty", async () => {
    const { app } = await setup();

    const res = await app.request("/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...SAME_ORIGIN },
      body: "",
    });

    expect(res.status).toBe(401);
  });

  it("replaces an existing session on a new login", async () => {
    const { post, signIn, auth } = await setup();
    const before = await signIn();

    const res = await post(
      "/login",
      { login: "admin", password: PASSWORD, _csrf: before.csrf },
      {
        cookie: before.cookie,
      },
    );

    expect(res.status).toBe(303);
    expect(auth.authenticate(before.token)).toBeNull();
  });
});

describe("forced password change", () => {
  it("sends users with a temporary password to the form until they changed it", async () => {
    const { app, signIn, post } = await setup({ mustChangePassword: true });
    const { res, cookie, csrf } = await signIn();
    expect(res.headers.get("location")).toBe("/account/password");

    const home = await app.request("/", { headers: { cookie } });
    expect(home.headers.get("location")).toBe("/account/password");
    const form = await app.request("/account/password", { headers: { cookie } });
    expect(await form.text()).toContain("Please choose your own password before you continue.");

    const invalid = await post(
      "/account/password",
      { _csrf: csrf, current: PASSWORD, password: "short" },
      { cookie },
    );
    expect(invalid.status).toBe(422);
    expect(await invalid.text()).toContain("the password must have at least 12 characters");

    const changed = await post(
      "/account/password",
      { _csrf: csrf, current: PASSWORD, password: "a much better passphrase" },
      { cookie },
    );
    expect([changed.status, changed.headers.get("location")]).toEqual([303, "/"]);
    expect((await app.request("/", { headers: { cookie } })).status).toBe(200);
  });

  it("passes unexpected errors on", async () => {
    const { auth, signIn, post } = await setup();
    const { cookie, csrf } = await signIn();
    auth.changePassword = async () => {
      throw new Error("database is locked");
    };

    const res = await post(
      "/account/password",
      { _csrf: csrf, current: "x", password: "y" },
      { cookie },
    );

    expect(res.status).toBe(500);
  });
});

describe("sign-out", () => {
  it("ends the session and clears the cookie", async () => {
    const { app, signIn, post, auth, cookieName } = await setup();
    const { cookie, csrf, token } = await signIn();

    const res = await post("/logout", { _csrf: csrf }, { cookie });

    expect([res.status, res.headers.get("location")]).toEqual([303, "/login"]);
    expect(res.headers.get("set-cookie")).toContain(`${cookieName}=; Max-Age=0`);
    expect(auth.authenticate(token)).toBeNull();
    expect((await app.request("/", { headers: { cookie } })).status).toBe(303);
  });

  it("sends visitors without a session to the login form", async () => {
    const { post } = await setup();

    const res = await post("/logout", {});

    expect(res.headers.get("location")).toBe("/login");
  });
});

describe("CSRF protection", () => {
  it.each([
    ["no origin information", {}],
    ["a foreign origin", { origin: "https://evil.example" }],
    ["a cross-site fetch", { "sec-fetch-site": "cross-site" }],
    [
      "a same-site but foreign origin",
      { origin: "https://other.example.com", "sec-fetch-site": "same-site" },
    ],
  ])("rejects a login with %s", async (_, headers) => {
    const { app } = await setup();

    const res = await app.request("/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
      body: `login=admin&password=${encodeURIComponent(PASSWORD)}`,
    });

    expect(res.status).toBe(403);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it.each([
    ["only the origin", { origin: ORIGIN }],
    ["only Sec-Fetch-Site", { "sec-fetch-site": "same-origin" }],
    ["a direct navigation", { "sec-fetch-site": "none" }],
  ])("accepts a login with %s", async (_, headers) => {
    const { app } = await setup();

    const res = await app.request("/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
      body: `login=admin&password=${encodeURIComponent(PASSWORD)}`,
    });

    expect(res.status).toBe(303);
  });

  it("requires the session's token once signed in", async () => {
    const { app, signIn, post, auth } = await setup();
    const { cookie, csrf, token } = await signIn();

    expect((await post("/logout", {}, { cookie })).status).toBe(403);
    expect((await post("/logout", { _csrf: "wrong" }, { cookie })).status).toBe(403);
    expect((await post("/logout", { _csrf: `${csrf}x` }, { cookie })).status).toBe(403);
    const json = await app.request("/logout", {
      method: "POST",
      headers: { ...SAME_ORIGIN, cookie, "content-type": "application/json" },
      body: JSON.stringify({ _csrf: csrf }),
    });
    expect(json.status).toBe(403);
    expect(auth.authenticate(token)).not.toBeNull();

    const multipart = new FormData();
    multipart.set("_csrf", csrf);
    const viaMultipart = await app.request("/logout", {
      method: "POST",
      headers: { ...SAME_ORIGIN, cookie },
      body: multipart,
    });
    expect(viaMultipart.status).toBe(303);
  });

  it("accepts the token in the X-CSRF-Token header (htmx)", async () => {
    const { app, signIn } = await setup();
    const { cookie, csrf } = await signIn();

    const res = await app.request("/logout", {
      method: "POST",
      headers: { ...SAME_ORIGIN, cookie, "x-csrf-token": csrf },
    });

    expect(res.status).toBe(303);
  });

  it("does not accept a token from a file field", async () => {
    const { app, signIn } = await setup();
    const { cookie, csrf } = await signIn();
    const multipart = new FormData();
    multipart.set("_csrf", new File([csrf], "token.txt"));

    const res = await app.request("/logout", {
      method: "POST",
      headers: { ...SAME_ORIGIN, cookie },
      body: multipart,
    });

    expect(res.status).toBe(403);
  });
});
