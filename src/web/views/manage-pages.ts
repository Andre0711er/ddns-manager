/** Pages for webhooks, users, the audit log, the profile and the settings. */
import type { TotpSetup, TwoFactorStatus } from "../../application/two-factor-service.js";
import { ALL_EVENTS, SUBSCRIBABLE_EVENT_TYPES } from "../../application/webhook-service.js";
import type { AuditEntry, Session, User, Webhook, WebhookDelivery } from "../../domain/entities.js";
import {
  badge,
  checkbox,
  csrfInput,
  emptyState,
  type FormState,
  field,
  formError,
  postButton,
  select,
  time,
} from "./components.js";
import { html, type SafeHtml } from "./html.js";
import { qrSvg } from "./qr.js";

/** Form field name of an event type checkbox. */
export const eventField = (type: string) => `event:${type}`;

function origin(url: string): string {
  return new URL(url).origin;
}

// --- webhooks ------------------------------------------------------------------

export function webhookListBody({
  webhooks,
  canStoreSecrets,
}: {
  readonly webhooks: readonly Webhook[];
  readonly canStoreSecrets: boolean;
}): SafeHtml {
  return html`<div class="page-header"><h1>Webhooks</h1>${
    canStoreSecrets ? html`<a class="button primary" href="/webhooks/new">New webhook</a>` : ""
  }</div>
${
  canStoreSecrets
    ? ""
    : html`<div class="notice warn">Webhooks need <code>DDNS_APP_SECRET</code> (at least 32 characters) to store their signing secrets. Set it and restart the service.</div>`
}
<p class="muted">Endpoints receive the events they subscribe to as signed POST requests. See <a href="https://www.standardwebhooks.com" rel="noreferrer">Standard Webhooks</a> for libraries that verify the signature.</p>
${
  webhooks.length === 0
    ? emptyState("No webhooks yet.")
    : html`<div class="table-wrap" tabindex="0" role="region" aria-label="Webhooks"><table><thead><tr><th>Name</th><th>Target</th><th>Events</th><th>State</th></tr></thead><tbody>
${webhooks.map(
  (
    webhook,
  ) => html`<tr><td><a href="/webhooks/${webhook.id}">${webhook.name}</a></td><td><code>${origin(webhook.url)}</code></td>
<td>${webhook.eventTypes.includes(ALL_EVENTS) ? "all events" : webhook.eventTypes.join(", ")}</td><td>${webhook.active ? badge("active", "ok") : badge("inactive", "warn")}</td></tr>`,
)}
</tbody></table></div>`
}`;
}

export function webhookFormBody({
  form,
  csrfToken,
  webhook,
}: {
  readonly form: FormState;
  readonly csrfToken: string;
  /** `null` for a new webhook. */
  readonly webhook: Webhook | null;
}): SafeHtml {
  return html`<h1>${webhook === null ? "New webhook" : `Edit ${webhook.name}`}</h1>
${formError(form)}
<form class="stack card" method="post" action="${webhook === null ? "/webhooks" : `/webhooks/${webhook.id}`}">
${csrfInput(csrfToken)}
${field({ name: "name", label: "Name", form, required: true })}
${field({
  name: "url",
  label: "URL",
  form,
  required: true,
  placeholder: "https://n8n.example.com/webhook/ddns",
  hint: "HTTPS to public addresses; private targets and plain HTTP need DDNS_WEBHOOK_ALLOWED_TARGETS.",
})}
<fieldset><legend>Events</legend>
${checkbox({ name: eventField(ALL_EVENTS), label: "All events, including ones added later", form })}
${SUBSCRIBABLE_EVENT_TYPES.map((type) => checkbox({ name: eventField(type), label: type, form }))}
${form.errors["eventTypes"] === undefined ? "" : html`<span class="error">${form.errors["eventTypes"]}</span>`}
</fieldset>
${checkbox({ name: "active", label: "Active", form })}
<div class="actions"><button type="submit" class="primary">${webhook === null ? "Create webhook" : "Save"}</button>
<a href="${webhook === null ? "/webhooks" : `/webhooks/${webhook.id}`}">Cancel</a></div>
</form>`;
}

export function webhookDetailBody({
  webhook,
  deliveries,
  csrfToken,
  canStoreSecrets,
}: {
  readonly webhook: Webhook;
  readonly deliveries: readonly WebhookDelivery[];
  readonly csrfToken: string;
  /** Without DDNS_APP_SECRET no new signing secret can be stored. */
  readonly canStoreSecrets: boolean;
}): SafeHtml {
  return html`<div class="page-header"><h1>${webhook.name}</h1>
<div class="actions"><a class="button" href="/webhooks/${webhook.id}/edit">Edit</a>
${postButton({ action: `/webhooks/${webhook.id}/test`, csrfToken, label: "Send test", confirm: "Send a test event to this endpoint now?" })}
${canStoreSecrets ? postButton({ action: `/webhooks/${webhook.id}/secret`, csrfToken, label: "New secret", confirm: "Create a new signing secret? The receiver must be updated at once." }) : ""}
${postButton({ action: `/webhooks/${webhook.id}/delete`, csrfToken, label: "Delete", kind: "danger", confirm: `Delete the webhook ${webhook.name}?` })}</div></div>
<div class="card">
<div><code>${webhook.url}</code></div>
<div>${webhook.active ? badge("active", "ok") : badge("inactive", "warn")} · ${
    webhook.eventTypes.includes(ALL_EVENTS) ? "all events" : webhook.eventTypes.join(", ")
  }</div>
</div>
<h2>Deliveries</h2>
${
  deliveries.length === 0
    ? emptyState("Nothing delivered yet.")
    : html`<div class="table-wrap" tabindex="0" role="region" aria-label="Deliveries"><table><thead><tr><th>Time</th><th>Event</th><th>Attempt</th><th>Result</th><th>Duration</th><th>Answer</th><th></th></tr></thead><tbody>
${deliveries.map(
  (
    delivery,
  ) => html`<tr><td>${time(delivery.at)}</td><td><code>${delivery.eventId}</code></td><td>${delivery.attempt}</td>
<td>${delivery.status === "delivered" ? badge(`HTTP ${delivery.httpStatus}`, "ok") : badge(delivery.httpStatus === null ? "no answer" : `HTTP ${delivery.httpStatus}`, "danger")}</td>
<td>${delivery.durationMs === null ? "" : `${delivery.durationMs} ms`}</td>
<td>${delivery.error === null ? html`<code>${delivery.responseExcerpt}</code>` : html`<span class="error">${delivery.error}</span>`}</td>
<td>${postButton({ action: `/webhooks/${webhook.id}/redeliver`, csrfToken, label: "Send again", confirm: "Send this event to the endpoint again?", fields: { eventId: delivery.eventId } })}</td></tr>`,
)}
</tbody></table></div>`
}`;
}

export function webhookSecretBody({
  webhook,
  secret,
  created,
}: {
  readonly webhook: Webhook;
  readonly secret: string;
  readonly created: boolean;
}): SafeHtml {
  return html`<h1>${created ? `Webhook ${webhook.name} created` : `New signing secret for ${webhook.name}`}</h1>
<div class="notice warn" role="alert">This secret is shown only now. Store it at the receiver before you leave this page.</div>
<div class="card">
<div class="field"><span>Signing secret</span><code id="webhook-secret" class="secret">${secret}</code>
<div class="actions"><button type="button" data-copy="webhook-secret">Copy secret</button></div></div>
<p class="muted">Requests carry <code>webhook-id</code>, <code>webhook-timestamp</code> and <code>webhook-signature</code> (Standard Webhooks). The receiver checks the signature with this secret.</p>
</div>
<p><a class="button primary" href="/webhooks/${webhook.id}">Done</a></p>`;
}

// --- users ---------------------------------------------------------------------

export function userListBody({ users }: { readonly users: readonly User[] }): SafeHtml {
  return html`<div class="page-header"><h1>Users</h1><a class="button primary" href="/users/new">New user</a></div>
<div class="table-wrap" tabindex="0" role="region" aria-label="Users"><table><thead><tr><th>User</th><th>Email</th><th>Role</th><th>State</th><th>Last sign-in</th></tr></thead><tbody>
${users.map(
  (
    user,
  ) => html`<tr><td><a href="/users/${user.id}">${user.username}</a></td><td>${user.email ?? ""}</td><td>${user.role}</td>
<td>${user.disabledAt === null ? (user.mustChangePassword ? badge("must change password", "warn") : badge("active", "ok")) : badge("disabled", "danger")}${user.totpEnabledAt === null ? "" : html` ${badge("2FA", "neutral")}`}</td>
<td>${time(user.lastLoginAt)}</td></tr>`,
)}
</tbody></table></div>`;
}

const ROLE_OPTIONS = [
  { value: "user", label: "User (own hosts only)" },
  { value: "admin", label: "Administrator" },
];

export function userFormBody({
  form,
  csrfToken,
  user,
}: {
  readonly form: FormState;
  readonly csrfToken: string;
  /** `null` for a new user. */
  readonly user: User | null;
}): SafeHtml {
  return html`<h1>${user === null ? "New user" : user.username}</h1>
${formError(form)}
${
  user === null
    ? ""
    : html`<div class="actions">
${postButton({ action: `/users/${user.id}/password`, csrfToken, label: "Reset password", confirm: `Give ${user.username} a new temporary password and end their sessions?` })}
${user.totpEnabledAt === null && user.totpSecretEnc === null ? "" : postButton({ action: `/users/${user.id}/2fa/reset`, csrfToken, label: "Reset two-factor sign-in", confirm: `Turn off two-factor sign-in for ${user.username} and end their sessions? Use this when they lost their device.` })}
${postButton({ action: `/users/${user.id}/delete`, csrfToken, label: "Delete", kind: "danger", confirm: `Delete ${user.username}? Their hosts stay, without owner.` })}
</div>`
}
<form class="stack card" method="post" action="${user === null ? "/users" : `/users/${user.id}`}">
${csrfInput(csrfToken)}
${user === null ? field({ name: "username", label: "Username", form, required: true, hint: "3–64 characters: a–z, 0–9, dot, underscore, hyphen" }) : ""}
${field({ name: "email", label: "Email", form, type: "email", hint: "Optional; can be used to sign in" })}
${select({ name: "role", label: "Role", form, options: ROLE_OPTIONS })}
${user === null ? "" : checkbox({ name: "disabled", label: "Disabled (cannot sign in; sessions end)", form })}
<div class="actions"><button type="submit" class="primary">${user === null ? "Create user" : "Save"}</button> <a href="/users">Cancel</a></div>
</form>`;
}

export function temporaryPasswordBody({
  user,
  password,
  created,
}: {
  readonly user: User;
  readonly password: string;
  readonly created: boolean;
}): SafeHtml {
  return html`<h1>${created ? `User ${user.username} created` : `Password of ${user.username} reset`}</h1>
<div class="notice warn" role="alert">This temporary password is shown only now. Pass it on securely; it must be changed at the first sign-in.</div>
<div class="card"><div class="field"><span>Temporary password</span><code id="temporary-password" class="secret">${password}</code>
<div class="actions"><button type="button" data-copy="temporary-password">Copy</button></div></div></div>
<p><a class="button primary" href="/users">Done</a></p>`;
}

// --- audit log -----------------------------------------------------------------

export function auditBody({
  entries,
  page,
  hasMore,
}: {
  readonly entries: readonly AuditEntry[];
  readonly page: number;
  readonly hasMore: boolean;
}): SafeHtml {
  return html`<h1>Audit log</h1>
${
  entries.length === 0
    ? emptyState("No entries.")
    : html`<div class="table-wrap" tabindex="0" role="region" aria-label="Audit log"><table><thead><tr><th>Time</th><th>Who</th><th>Action</th><th>Object</th><th>Changes</th><th class="hide-small">Address</th></tr></thead><tbody>
${entries.map(
  (entry) => html`<tr><td>${time(entry.at)}</td><td>${
    entry.username === null ? html`<span class="muted">system</span>` : entry.username
  }</td><td><code>${entry.action}</code></td><td>${entry.entity}${entry.entityId === null ? "" : ` ${entry.entityId}`}</td>
<td>${entry.diff === null ? "" : html`<code>${JSON.stringify(entry.diff)}</code>`}</td><td class="hide-small"><code>${entry.ip ?? ""}</code></td></tr>`,
)}
</tbody></table></div>`
}
<div class="actions">${page > 1 ? html`<a class="button" href="/audit?page=${page - 1}">Newer</a>` : ""}${
    hasMore ? html`<a class="button" href="/audit?page=${page + 1}">Older</a>` : ""
  }</div>`;
}

// --- profile -------------------------------------------------------------------

export function profileBody({
  user,
  sessions,
  currentIdHash,
  csrfToken,
  twoFactor,
}: {
  readonly user: User;
  readonly sessions: readonly Session[];
  readonly currentIdHash: string;
  readonly csrfToken: string;
  readonly twoFactor: TwoFactorStatus;
}): SafeHtml {
  return html`<h1>Profile</h1>
<div class="card">
<div><strong>${user.username}</strong> · ${user.role}${user.email === null ? "" : html` · ${user.email}`}</div>
<p><a class="button" href="/account/password">Change password</a></p>
</div>
<h2>Two-factor sign-in</h2>
<div class="card">${twoFactorSection(twoFactor, csrfToken)}</div>
<h2>Sessions</h2>
<div class="table-wrap" tabindex="0" role="region" aria-label="Sessions"><table><thead><tr><th>Signed in</th><th>Last active</th><th>Address</th><th class="hide-small">Browser</th><th></th></tr></thead><tbody>
${sessions.map((session) => {
  const current = session.idHash === currentIdHash;
  return html`<tr><td>${time(session.createdAt)}</td><td>${time(session.lastSeenAt)}</td><td><code>${session.ip ?? ""}</code></td><td class="hide-small">${session.userAgent ?? ""}</td>
<td>${
    current
      ? badge("this session", "ok")
      : html`<form class="inline" method="post" action="/account/sessions/end" hx-confirm="End this session?">${csrfInput(csrfToken)}<input type="hidden" name="session" value="${session.idHash}"><button type="submit">End</button></form>`
  }</td></tr>`;
})}
</tbody></table></div>`;
}

function twoFactorSection(status: TwoFactorStatus, csrfToken: string): SafeHtml {
  if (!status.available) {
    return html`<p class="muted">Two-factor sign-in needs <code>DDNS_APP_SECRET</code> to be set on the server.</p>`;
  }
  if (!status.enabled) {
    return html`<p>${badge("off", "warn")} Sign in with a code from an authenticator app in addition to your password.</p>
<form method="post" action="/account/2fa/setup">${csrfInput(csrfToken)}<button type="submit" class="primary">Set up two-factor sign-in</button></form>`;
  }
  const passwordForm = (action: string, label: string, kind: string, confirm: string, id: string) =>
    html`<form class="stack" method="post" action="${action}" hx-confirm="${confirm}">${csrfInput(csrfToken)}
<div class="field"><label for="${id}">Password</label><input id="${id}" name="password" type="password" required autocomplete="current-password"></div>
<div class="actions"><button type="submit"${kind === "" ? "" : html` class="${kind}"`}>${label}</button></div></form>`;
  return html`<p>${badge("on", "ok")} ${status.unusedRecoveryCodes} of 10 recovery codes left.</p>
<details><summary>New recovery codes</summary>
${passwordForm("/account/2fa/recovery-codes", "Create new recovery codes", "", "Create new recovery codes? The old ones stop working.", "codes-password")}
</details>
<details><summary>Turn off</summary>
${passwordForm("/account/2fa/disable", "Turn off two-factor sign-in", "danger", "Turn off two-factor sign-in?", "disable-password")}
</details>`;
}

export function twoFactorSetupBody({
  setup,
  csrfToken,
  form,
}: {
  readonly setup: TotpSetup;
  readonly csrfToken: string;
  readonly form: FormState;
}): SafeHtml {
  return html`<h1>Set up two-factor sign-in</h1>
<div class="card stack">
<p>1. Scan this QR code with an authenticator app (for example Aegis, 2FAS, Google Authenticator or 1Password), or enter the key by hand.</p>
${qrSvg(setup.uri, "QR code for the authenticator app")}
<div class="field"><span>Key</span><code id="totp-secret" class="secret">${setup.secret.replace(/(.{4})/g, "$1 ").trim()}</code>
<div class="actions"><button type="button" data-copy="totp-secret">Copy key</button></div></div>
<p>2. Enter the code the app shows, and your password.</p>
${formError(form)}
<form class="stack" method="post" action="/account/2fa/confirm">${csrfInput(csrfToken)}
${field({ name: "code", label: "Code", form: { ...form, values: {} }, required: true, autocomplete: "one-time-code" })}
${field({ name: "password", label: "Password", form: { ...form, values: {} }, type: "password", required: true, autocomplete: "current-password", hint: "Your password, to confirm that it is you." })}
<div class="actions"><button type="submit" class="primary">Turn on</button> <a href="/account">Cancel</a></div>
</form>
</div>`;
}

export function recoveryCodesBody({ codes }: { readonly codes: readonly string[] }): SafeHtml {
  return html`<h1>Recovery codes</h1>
<div class="notice warn" role="alert">These codes are shown only now. Keep them somewhere safe: each one signs you in once if you lose your authenticator app.</div>
<div class="card"><pre id="recovery-codes" tabindex="0" aria-label="Recovery codes">${codes.join("\n")}</pre>
<div class="actions"><button type="button" data-copy="recovery-codes">Copy codes</button></div></div>
<p><a class="button primary" href="/account">Done</a></p>`;
}

// --- settings ------------------------------------------------------------------

export interface SettingsGroup {
  readonly title: string;
  readonly items: readonly { readonly label: string; readonly value: string }[];
}

export function settingsBody({ groups }: { readonly groups: readonly SettingsGroup[] }): SafeHtml {
  return html`<h1>Settings</h1>
<p class="muted">The service is configured with <code>DDNS_*</code> environment variables (see the README). This page shows the values in effect; secrets are only marked as set or not set.</p>
${groups.map(
  (
    group,
  ) => html`<h2>${group.title}</h2><div class="table-wrap" tabindex="0" role="region" aria-label="${group.title}"><table><tbody>
${group.items.map((item) => html`<tr><th scope="row">${item.label}</th><td><code>${item.value}</code></td></tr>`)}
</tbody></table></div>`,
)}`;
}
