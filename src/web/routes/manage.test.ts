import { describe, expect, it } from "vitest";
import { createWebTest } from "../../../test/helpers/web.js";
import { SYSTEM, type UserActor } from "../../application/actor.js";
import { ValidationError, WebhookSendError } from "../../application/errors.js";
import { AUDIT_PAGE_SIZE } from "./manage.js";

async function setup({ role = "admin" as "admin" | "user", withAppSecret = true } = {}) {
  const web = await createWebTest({ withAppSecret });
  const admin = await web.createUser("admin", "admin");
  const user = await web.createUser("owner", "user");
  const browser = await web.signIn(role === "admin" ? "admin" : "owner");
  return { ...web, admin, user, browser };
}

const text = (res: Response) => res.text();
const webhookInput = {
  name: "n8n",
  url: "https://n8n.example.com/webhook/secret-path",
  eventTypes: ["host.ip_changed"],
};

describe("menu", () => {
  it("shows the management pages to administrators only", async () => {
    const admin = await text(await (await setup()).browser.get("/"));
    const user = await text(await (await setup({ role: "user" })).browser.get("/"));

    for (const path of ["/webhooks", "/users", "/audit", "/settings"]) {
      expect(admin).toContain(`href="${path}"`);
      expect(user).not.toContain(`href="${path}"`);
    }
    expect(user).toContain('href="/account"');
  });

  it.each([
    ["/webhooks"],
    ["/webhooks/new"],
    ["/users"],
    ["/users/new"],
    ["/audit"],
    ["/settings"],
  ])("refuses %s to users", async (path) => {
    const { browser } = await setup({ role: "user" });

    expect((await browser.get(path)).status).toBe(403);
  });
});

describe("webhooks", () => {
  it("creates a webhook and shows the signing secret once", async () => {
    const { browser, webhooks } = await setup();

    const form = await text(await browser.get("/webhooks/new"));
    expect(form).toContain('name="event:host.ip_changed" checked');
    expect(form).not.toContain("event:webhook.test");

    const res = await browser.send("/webhooks", {
      name: "n8n",
      url: "https://n8n.example.com/hook",
      "event:host.ip_changed": "on",
      "event:sync.failed": "on",
      active: "on",
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("hx-push-url")).toBe("false");
    const page = await res.text();
    expect(page).toContain("Webhook n8n created");
    expect(page).toMatch(/<code id="webhook-secret" class="secret">whsec_test\d+<\/code>/);
    expect(webhooks.list(SYSTEM)[0]).toMatchObject({
      eventTypes: ["host.ip_changed", "sync.failed"],
      active: true,
    });
  });

  it("shows validation errors at the field", async () => {
    const { browser } = await setup();

    const noEvents = await browser.send("/webhooks", {
      name: "n8n",
      url: "https://n8n.example.com/hook",
    });
    expect(noEvents.status).toBe(422);
    expect(await noEvents.text()).toContain(
      '<span class="error">select at least one event type</span>',
    );

    const badUrl = await text(
      await browser.send("/webhooks", { name: "n8n", url: "http://x", "event:*": "on" }),
    );
    expect(badUrl).toContain("invalid URL: only https in tests");
  });

  it("explains a missing DDNS_APP_SECRET", async () => {
    const { browser } = await setup({ withAppSecret: false });

    const list = await text(await browser.get("/webhooks"));
    expect(list).toContain("Webhooks need <code>DDNS_APP_SECRET</code>");
    expect(list).not.toContain("New webhook");

    const res = await browser.send("/webhooks", {
      name: "n8n",
      url: "https://x.example.com",
      "event:*": "on",
    });
    expect(res.status).toBe(422);
    expect(await res.text()).toContain(
      '<div class="notice danger" role="alert">webhooks need DDNS_APP_SECRET to be set</div>',
    );
  });

  it("lists, shows, edits, tests and deletes webhooks", async () => {
    const { browser, webhooks, sent, reply } = await setup();
    const { webhook } = webhooks.create(SYSTEM, webhookInput);

    const list = await text(await browser.get("/webhooks"));
    expect(list).toContain("<code>https://n8n.example.com</code>");
    expect(list).not.toContain("secret-path");
    expect(list).toContain("host.ip_changed");

    expect(await text(await browser.get(`/webhooks/${webhook.id}`))).toContain(
      "Nothing delivered yet.",
    );

    const tested = await browser.send(`/webhooks/${webhook.id}/test`);
    expect(tested.headers.get("location")).toBe(`/webhooks/${webhook.id}`);
    expect(sent).toHaveLength(1);
    reply({ status: 500, durationMs: 9, excerpt: "boom" });
    await browser.send(`/webhooks/${webhook.id}/test`);
    reply(new WebhookSendError("timed out after 10000 ms"));
    await browser.send(`/webhooks/${webhook.id}/test`);

    const detail = await text(await browser.get(`/webhooks/${webhook.id}`));
    expect(detail).toContain('<span class="badge ok">HTTP 200</span>');
    expect(detail).toContain('<span class="badge danger">HTTP 500</span>');
    expect(detail).toContain('<span class="badge danger">no answer</span>');
    expect(detail).toContain('<span class="error">timed out after 10000 ms</span>');
    expect(detail).toContain("<td>9 ms</td>");

    const edit = await text(await browser.get(`/webhooks/${webhook.id}/edit`));
    expect(edit).toContain('name="event:host.ip_changed" checked');
    const saved = await browser.send(`/webhooks/${webhook.id}`, {
      name: "renamed",
      url: webhook.url,
      "event:*": "on",
    });
    expect(saved.headers.get("location")).toBe(`/webhooks/${webhook.id}`);
    expect(webhooks.get(SYSTEM, webhook.id)).toMatchObject({
      name: "renamed",
      eventTypes: ["*"],
      active: false,
    });
    expect(await text(await browser.get("/webhooks"))).toContain("all events");
    const changed = await text(await browser.get(`/webhooks/${webhook.id}`));
    expect(changed).toContain('<span class="badge warn">inactive</span> · all events');
    expect((await browser.get("/webhooks/abc")).status).toBe(404);

    const bad = await browser.send(`/webhooks/${webhook.id}`, {
      name: "",
      url: webhook.url,
      "event:*": "on",
    });
    expect(bad.status).toBe(422);

    const deleted = await browser.send(`/webhooks/${webhook.id}/delete`);
    expect(deleted.headers.get("location")).toBe("/webhooks");
    expect(webhooks.list(SYSTEM)).toEqual([]);
  });

  it("reports the outcome of a test and of a redelivery as a message", async () => {
    const { browser, webhooks, reply, app } = await setup();
    const { webhook } = webhooks.create(SYSTEM, webhookInput);
    const flash = async (res: Response) => {
      const cookie = (res.headers.get("set-cookie") as string).split(";")[0] as string;
      const page = await app.request(`/webhooks/${webhook.id}`, {
        headers: { cookie: `${browser.cookie}; ${cookie}` },
      });
      return page.text();
    };

    expect(await flash(await browser.send(`/webhooks/${webhook.id}/test`))).toContain(
      "The test event was delivered.",
    );
    reply({ status: 410, durationMs: 1, excerpt: "" });
    expect(await flash(await browser.send(`/webhooks/${webhook.id}/test`))).toContain(
      "The test event was not accepted: HTTP 410.",
    );
    reply(new WebhookSendError("blocked: private"));
    expect(await flash(await browser.send(`/webhooks/${webhook.id}/test`))).toContain(
      "The test event was not accepted: blocked: private.",
    );

    const eventId = webhooks.deliveries(SYSTEM, webhook.id, 1)[0]?.eventId as string;
    const detail = await text(await browser.get(`/webhooks/${webhook.id}`));
    expect(detail).toContain(`<input type="hidden" name="eventId" value="${eventId}">`);

    expect(
      await flash(await browser.send(`/webhooks/${webhook.id}/redeliver`, { eventId })),
    ).toContain("The event was delivered again.");
    reply({ status: 503, durationMs: 1, excerpt: "" });
    expect(
      await flash(await browser.send(`/webhooks/${webhook.id}/redeliver`, { eventId })),
    ).toContain("The event was not accepted: HTTP 503.");
    reply(new WebhookSendError("timed out"));
    expect(
      await flash(await browser.send(`/webhooks/${webhook.id}/redeliver`, { eventId })),
    ).toContain("The event was not accepted: timed out.");
    expect(
      (await browser.send(`/webhooks/${webhook.id}/redeliver`, { eventId: "evt_gone" })).status,
    ).toBe(404);
  });

  it("rotates the signing secret", async () => {
    const { browser, webhooks } = await setup();
    const { webhook } = webhooks.create(SYSTEM, webhookInput);

    const page = await text(await browser.send(`/webhooks/${webhook.id}/secret`));

    expect(page).toContain("New signing secret for n8n");
    expect((await browser.get("/webhooks/99")).status).toBe(404);
  });

  it("creates no new secret without DDNS_APP_SECRET", async () => {
    const { browser, webhooks, repositories, app } = await setup({ withAppSecret: false });
    const webhook = repositories.webhooks.create({
      name: "legacy",
      url: "https://n8n.example.com/hook",
      eventTypes: ["host.ip_changed"],
      active: true,
      secretEnc: "sealed-before",
    });

    expect(await text(await browser.get(`/webhooks/${webhook.id}`))).not.toContain("New secret");
    const res = await browser.send(`/webhooks/${webhook.id}/secret`);
    expect(res.headers.get("location")).toBe(`/webhooks/${webhook.id}`);
    const cookie = (res.headers.get("set-cookie") as string).split(";")[0] as string;
    const page = await app.request(`/webhooks/${webhook.id}`, {
      headers: { cookie: `${browser.cookie}; ${cookie}` },
    });
    expect(await page.text()).toContain("No new secret was created: DDNS_APP_SECRET is not set.");
    expect(webhooks.get(SYSTEM, webhook.id).secretEnc).toBe("sealed-before");
  });
});

describe("users", () => {
  it("creates a user with a temporary password", async () => {
    const { browser, users } = await setup();

    expect(await text(await browser.get("/users/new"))).toContain('<option value="user" selected>');
    const res = await browser.send("/users", {
      username: "Operator",
      email: "ops@example.com",
      role: "user",
    });

    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page).toContain("User operator created");
    expect(page).toContain(
      '<code id="temporary-password" class="secret">Temporary-Password-1</code>',
    );
    expect(users.list(SYSTEM).map((u) => u.username)).toContain("operator");
    expect(await text(await browser.get("/users"))).toContain(
      '<span class="badge warn">must change password</span>',
    );
  });

  it("shows validation errors", async () => {
    const { browser } = await setup();

    const res = await browser.send("/users", { username: "x", role: "user" });

    expect(res.status).toBe(422);
    expect(await res.text()).toContain("the username must have 3 to 64 characters");
  });

  it("reports a taken username or email on the form", async () => {
    const { browser, user } = await setup();
    await browser.send("/users", { username: "ops", email: "ops@example.com", role: "user" });

    const create = await browser.send("/users", { username: "OWNER", role: "user" });
    expect(create.status).toBe(422);
    expect(await create.text()).toContain("the username or email address is already taken");

    const update = await browser.send(`/users/${user.id}`, {
      email: "OPS@example.com",
      role: "user",
    });
    expect(update.status).toBe(422);
    expect(await update.text()).toContain("the username or email address is already taken");
  });

  it("edits, disables, resets and deletes users", async () => {
    const { browser, users, user, auth } = await setup();
    const owner = await createWebSessionFor(auth, "owner");

    const form = await text(await browser.get(`/users/${user.id}`));
    expect(form).toContain('<option value="user" selected>');

    const saved = await browser.send(`/users/${user.id}`, {
      email: "owner@example.com",
      role: "user",
      disabled: "on",
    });
    expect(saved.headers.get("location")).toBe("/users");
    expect(users.get(SYSTEM, user.id)).toMatchObject({ email: "owner@example.com" });
    expect(auth.authenticate(owner)).toBeNull();
    expect(await text(await browser.get("/users"))).toContain(
      '<span class="badge danger">disabled</span>',
    );

    const reset = await text(await browser.send(`/users/${user.id}/password`));
    expect(reset).toContain("Password of owner reset");

    const deleted = await browser.send(`/users/${user.id}/delete`);
    expect(deleted.headers.get("location")).toBe("/users");
    expect((await browser.get(`/users/${user.id}`)).status).toBe(404);
  });

  it("protects the last administrator and explains why", async () => {
    const { browser, admin, app } = await setup();

    const demote = await browser.send(`/users/${admin.id}`, { email: "", role: "user" });
    expect(demote.status).toBe(422);
    expect(await demote.text()).toContain("you cannot demote or disable yourself");

    const deleted = await browser.send(`/users/${admin.id}/delete`);
    expect(deleted.headers.get("location")).toBe(`/users/${admin.id}`);
    const cookie = (deleted.headers.get("set-cookie") as string).split(";")[0] as string;
    const page = await app.request(`/users/${admin.id}`, {
      headers: { cookie: `${browser.cookie}; ${cookie}` },
    });
    expect(await page.text()).toContain("admin was not deleted: you cannot delete yourself.");
  });
});

describe("audit log", () => {
  it("lists entries with user names and pages through them", async () => {
    const { browser, repositories, admin } = await setup();
    for (let i = 0; i < AUDIT_PAGE_SIZE; i++) {
      repositories.auditLog.append({
        userId: i === 0 ? null : admin.id,
        username: i === 0 ? null : "admin",
        action: "host.updated",
        entity: "host",
        entityId: i === 1 ? null : String(i),
        diff: i === 2 ? { ttl: { old: 60, new: 300 } } : null,
        ip: i === 3 ? "9.9.9.9" : null,
      });
    }

    const first = await text(await browser.get("/audit"));
    expect(first).toContain("<td>admin</td>");
    expect(first).toContain('href="/audit?page=2"');
    expect(first).not.toContain("Newer");

    const second = await text(await browser.get("/audit?page=2"));
    expect(second).toContain('href="/audit?page=1"');
    expect(second).not.toContain("Older");
    const all = first + second;
    expect(all).toContain('<span class="muted">system</span>');
    expect(all).toContain(
      "<code>{&quot;ttl&quot;:{&quot;old&quot;:60,&quot;new&quot;:300}}</code>",
    );
    expect(all).toContain("<code>9.9.9.9</code>");
    expect(await text(await browser.get("/audit?page=99"))).toContain("No entries.");
    expect(await text(await browser.get("/audit?page=0"))).toContain("Audit log");
    const huge = await browser.get(`/audit?page=${"9".repeat(40)}`);
    expect(huge.status).toBe(200);
    expect(await text(huge)).toContain('href="/audit?page=');
  });

  it("still names users after they were deleted", async () => {
    const { browser, users, user, admin, createUser } = await setup();
    const former = await createUser("former", "admin");
    const actor: UserActor = {
      kind: "user",
      userId: former.id,
      username: "former",
      role: "admin",
      ip: null,
    };
    users.update(actor, user.id, { email: "owner@example.com" });
    users.delete({ ...actor, userId: admin.id, username: "admin" }, former.id);

    const page = await text(await browser.get("/audit"));
    expect(page).toContain("<td>former</td>");
    expect(page).toContain("<td>admin</td>");
    expect(page).not.toContain('<span class="muted">system</span>');
  });
});

describe("profile", () => {
  it("lists the sessions and ends other ones", async () => {
    const { browser, auth } = await setup();
    const other = await createWebSessionFor(auth, "admin");

    const page = await text(await browser.get("/account"));
    expect(page).toContain("<h1>Profile</h1>");
    expect(page).toContain('<span class="badge ok">this session</span>');
    const idHash = /name="session" value="([^"]+)"/.exec(page)?.[1] as string;

    const ended = await browser.send("/account/sessions/end", { session: idHash });
    expect(ended.headers.get("location")).toBe("/account");
    expect(auth.authenticate(other)).toBeNull();

    const again = await browser.send("/account/sessions/end", { session: idHash });
    expect(again.headers.get("location")).toBe("/account");
  });

  it("shows email and role for users too", async () => {
    const { browser, users, user } = await setup({ role: "user" });
    users.update(SYSTEM, user.id, { email: "owner@example.com" });

    expect(await text(await browser.get("/account"))).toContain(
      "<strong>owner</strong> · user · owner@example.com",
    );
  });
});

describe("settings", () => {
  it("shows the configuration in effect", async () => {
    const { browser } = await setup();

    const page = await text(await browser.get("/settings"));

    expect(page).toContain("<h2>Service</h2>");
    expect(page).toContain(
      '<th scope="row">Public URL</th><td><code>https://dyndns.example.com</code></td>',
    );
  });
});

describe("errors", () => {
  it.each([
    ["/webhooks", { name: "x" }],
    ["/webhooks/1", { name: "x" }],
    ["/users", { username: "x" }],
    ["/users/1", {}],
    ["/users/1/delete", {}],
  ])("passes unexpected errors of %s on", async (path, fields) => {
    const { browser, webhooks, users } = await setup();
    webhooks.create(SYSTEM, webhookInput);
    const boom = () => {
      throw new Error("database is locked");
    };
    webhooks.create = boom;
    webhooks.update = boom;
    users.create = async () => boom();
    users.update = boom;
    users.delete = boom;

    expect((await browser.send(path, fields)).status).toBe(500);
  });

  it("keeps validation errors that belong to no field above the form", async () => {
    const { browser, users } = await setup();
    users.create = async () => {
      throw new ValidationError("something about the whole form");
    };

    const res = await browser.send("/users", { username: "ops", role: "user" });

    expect(await res.text()).toContain(
      '<div class="notice danger" role="alert">something about the whole form</div>',
    );
  });
});

/** Signs a user in directly and returns the session token. */
async function createWebSessionFor(
  auth: Awaited<ReturnType<typeof createWebTest>>["auth"],
  login: string,
): Promise<string> {
  const result = await auth.login({
    login,
    password: "correct horse battery staple",
    ip: null,
    userAgent: null,
  });
  if (!result.ok) throw new Error("login failed");
  return result.token;
}
