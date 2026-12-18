/** Pages of the admin UI for hosts, CNAMEs, domains, the update log and the dashboard. */
import type {
  Cname,
  Host,
  ManagedDomain,
  SyncState,
  UpdateLogEntry,
  UpdateLogResult,
} from "../../domain/entities.js";
import { MAX_TTL, MIN_TTL } from "../../domain/records.js";
import type { Snippet } from "../../domain/snippets.js";
import {
  type BadgeKind,
  badge,
  checkbox,
  csrfInput,
  emptyState,
  type FormState,
  field,
  formError,
  postButton,
  select,
  textarea,
  time,
} from "./components.js";
import { html, type SafeHtml } from "./html.js";

export const UPDATE_RESULTS: readonly UpdateLogResult[] = [
  "good",
  "nochg",
  "badauth",
  "notfqdn",
  "nohost",
  "numhost",
  "abuse",
  "badrequest",
  "911",
];

const RESULT_KINDS: Readonly<Record<UpdateLogResult, BadgeKind>> = {
  good: "ok",
  nochg: "neutral",
  badauth: "danger",
  notfqdn: "warn",
  nohost: "warn",
  numhost: "warn",
  abuse: "danger",
  badrequest: "warn",
  "911": "danger",
};

export function resultBadge(result: UpdateLogResult): SafeHtml {
  return badge(result, RESULT_KINDS[result]);
}

function syncBadge(states: readonly SyncState[]): SafeHtml {
  if (states.some((state) => state.status === "failed")) return badge("sync failed", "danger");
  if (states.some((state) => state.status === "pending")) return badge("pending", "warn");
  return states.length === 0 ? badge("not synced") : badge("in sync", "ok");
}

function addresses(host: Host): SafeHtml {
  const families = [
    host.ipv4Enabled
      ? host.ipv4 === null
        ? html`<span class="muted">IPv4 –</span>`
        : html`<code>${host.ipv4.text}</code>`
      : "",
    host.ipv6Enabled
      ? host.ipv6 === null
        ? html`<span class="muted">IPv6 –</span>`
        : html`<code>${host.ipv6.text}</code>`
      : "",
  ].filter((part) => part !== "");
  return families.length === 0
    ? html`<span class="muted">no address family enabled</span>`
    : html`${families.map((part, i) => html`${i > 0 ? html`<br>` : ""}${part}`)}`;
}

function lastChange(host: Host): string | null {
  const times = [host.ipv4UpdatedAt, host.ipv6UpdatedAt].filter((t): t is string => t !== null);
  return times.length === 0 ? null : (times.sort().at(-1) as string);
}

// --- dashboard -----------------------------------------------------------------

export function dashboardBody({
  hosts,
  failed,
  recent,
  hostNames,
}: {
  readonly hosts: readonly Host[];
  readonly failed: readonly SyncState[];
  readonly recent: readonly UpdateLogEntry[];
  readonly hostNames: ReadonlyMap<number, string>;
}): SafeHtml {
  const enabled = hosts.filter((host) => host.enabled).length;
  return html`<h1>Dashboard</h1>
<div class="grid">
<div class="card"><div class="muted">Hosts</div><div class="stat">${hosts.length}</div><div class="muted">${enabled} enabled</div></div>
<div class="card"><div class="muted">Sync problems</div><div class="stat">${failed.length}</div><div class="muted">${failed.length === 0 ? "all records in sync" : "records could not be written"}</div></div>
<div class="card"><div class="muted">Updates shown</div><div class="stat">${recent.length}</div><div class="muted"><a href="/updates">open the update log</a></div></div>
</div>
${
  failed.length === 0
    ? ""
    : html`<h2>Sync problems</h2>
<div class="table-wrap" tabindex="0" role="region" aria-label="Sync problems"><table><thead><tr><th>Record</th><th>Type</th><th>Error</th><th>Since</th></tr></thead><tbody>
${failed.map((state) => html`<tr><td><code>${state.recordName}</code></td><td>${state.recordType}</td><td>${state.lastError}</td><td>${time(state.updatedAt)}</td></tr>`)}
</tbody></table></div>`
}
<h2>Recent updates</h2>
${recent.length === 0 ? emptyState("No update requests yet.") : updateTable(recent, hostNames)}`;
}

// --- hosts ---------------------------------------------------------------------

export function hostListBody({
  hosts,
  search,
  isAdmin,
  sync,
}: {
  readonly hosts: readonly Host[];
  readonly search: string;
  readonly isAdmin: boolean;
  readonly sync: ReadonlyMap<string, readonly SyncState[]>;
}): SafeHtml {
  return html`<div class="page-header"><h1>Hosts</h1>${isAdmin ? html`<a class="button primary" href="/hosts/new">New host</a>` : ""}</div>
<form method="get" action="/hosts" role="search" class="card">
<label for="host-search">Search</label>
<input id="host-search" type="search" name="q" value="${search}" placeholder="Name, description or update username" hx-get="/hosts" hx-trigger="input changed delay:300ms" hx-target="#host-table" hx-select="#host-table" hx-swap="outerHTML" hx-push-url="true">
</form>
<div id="host-table" class="table-wrap" tabindex="0" role="region" aria-label="Hosts">${
    hosts.length === 0
      ? emptyState(search === "" ? "No hosts yet." : "No host matches the search.")
      : html`<table><thead><tr><th>Host</th><th>Addresses</th><th>Last change</th><th>DNS</th><th class="hide-small">Description</th></tr></thead><tbody>
${hosts.map(
  (
    host,
  ) => html`<tr><td><a href="/hosts/${host.id}">${host.fqdn}</a>${host.enabled ? "" : html` ${badge("disabled", "warn")}`}</td>
<td>${addresses(host)}</td><td>${time(lastChange(host))}</td><td>${syncBadge(sync.get(host.fqdn) as SyncState[])}</td><td class="hide-small">${host.description}</td></tr>`,
)}
</tbody></table>`
  }</div>`;
}

export function hostDetailBody({
  host,
  sync,
  updates,
  cnames,
  isAdmin,
  csrfToken,
}: {
  readonly host: Host;
  readonly sync: readonly SyncState[];
  readonly updates: readonly UpdateLogEntry[];
  readonly cnames: readonly Cname[];
  readonly isAdmin: boolean;
  readonly csrfToken: string;
}): SafeHtml {
  return html`<div class="page-header"><h1>${host.fqdn}</h1>
<div class="actions"><a class="button" href="/hosts/${host.id}/edit">Edit</a>
${postButton({ action: `/hosts/${host.id}/secret`, csrfToken, label: "New update secret", confirm: "Create a new update secret? The old one stops working at once." })}
${isAdmin ? postButton({ action: `/hosts/${host.id}/delete`, csrfToken, label: "Delete", kind: "danger", confirm: `Delete ${host.fqdn} and its DNS records?` }) : ""}</div></div>
<div class="grid">
<div class="card"><div class="muted">Addresses</div>${addresses(host)}<div class="muted">changed ${time(lastChange(host))}</div></div>
<div class="card"><div class="muted">Settings</div>
<div>TTL ${host.ttl} s · ${host.enabled ? badge("enabled", "ok") : badge("disabled", "warn")}</div>
<div>Update username <code>${host.updateUsername}</code></div>
${host.allowPrivateIps ? html`<div>${badge("private addresses allowed", "warn")}</div>` : ""}</div>
</div>
${host.description === "" ? "" : html`<p>${host.description}</p>`}
<h2>DNS records</h2>
${
  sync.length === 0
    ? emptyState("Nothing synced yet; records are written after the first update.")
    : html`<div class="table-wrap" tabindex="0" role="region" aria-label="DNS records"><table><thead><tr><th>Record</th><th>Type</th><th>Value</th><th>Status</th><th>Synced</th></tr></thead><tbody>
${sync.map(
  (
    state,
  ) => html`<tr><td><code>${state.recordName}</code></td><td>${state.recordType}</td><td><code>${state.desiredValue ?? "(delete)"}</code></td>
<td>${state.status === "synced" ? badge("in sync", "ok") : state.status === "pending" ? badge("pending", "warn") : html`${badge("failed", "danger")} <span class="error">${state.lastError}</span>`}</td><td>${time(state.syncedAt)}</td></tr>`,
)}
</tbody></table></div>`
}
${
  cnames.length === 0
    ? ""
    : html`<h2>CNAMEs pointing here</h2><ul>${cnames.map((cname) => html`<li><code>${cname.fqdn}</code></li>`)}</ul>`
}
<h2>Recent updates</h2>
${updates.length === 0 ? emptyState("No update requests yet.") : updateTable(updates, new Map([[host.id, host.fqdn]]))}
<p><a href="/updates?host=${host.id}">All updates of this host</a></p>`;
}

export function hostFormBody({
  form,
  csrfToken,
  domains,
  owners,
  host,
  isAdmin,
}: {
  readonly form: FormState;
  readonly csrfToken: string;
  readonly domains: readonly ManagedDomain[];
  readonly owners: readonly { readonly id: number; readonly username: string }[];
  /** `null` for a new host. */
  readonly host: Host | null;
  readonly isAdmin: boolean;
}): SafeHtml {
  const title = host === null ? "New host" : `Edit ${host.fqdn}`;
  return html`<h1>${title}</h1>
${formError(form)}
<form class="stack card" method="post" action="${host === null ? "/hosts" : `/hosts/${host.id}`}">
${csrfInput(csrfToken)}
${
  host === null
    ? html`${field({ name: "hostname", label: "Host name", form, required: true, hint: "One label, e.g. home" })}
${select({ name: "domainId", label: "Domain", form, options: domains.map((d) => ({ value: String(d.id), label: d.fqdn })) })}`
    : ""
}
${field({ name: "ttl", label: "TTL (seconds)", form, type: "number", min: MIN_TTL, max: MAX_TTL, hint: host === null ? "Empty for the domain default" : undefined })}
${isAdmin ? field({ name: "updateUsername", label: "Update username", form, hint: host === null ? "Empty for the host name" : undefined }) : ""}
<fieldset><legend>Address families</legend>
${checkbox({ name: "ipv4Enabled", label: "IPv4 (A record)", form })}
${checkbox({ name: "ipv6Enabled", label: "IPv6 (AAAA record)", form })}
${isAdmin ? checkbox({ name: "allowPrivateIps", label: "Allow private and other non-public addresses", form }) : ""}
</fieldset>
${checkbox({ name: "enabled", label: "Enabled (a disabled host answers nohost and has no records)", form })}
${
  isAdmin
    ? select({
        name: "ownerUserId",
        label: "Owner",
        form,
        options: [
          { value: "", label: "(none)" },
          ...owners.map((u) => ({ value: String(u.id), label: u.username })),
        ],
        hint: "Users see and manage only the hosts they own.",
      })
    : ""
}
${textarea({ name: "description", label: "Description", form })}
<div class="actions"><button type="submit" class="primary">${host === null ? "Create host" : "Save"}</button>
<a href="${host === null ? "/hosts" : `/hosts/${host.id}`}">Cancel</a></div>
</form>`;
}

/** Shown once after a host was created or got a new secret. */
export function secretBody({
  host,
  secret,
  snippets,
  created,
}: {
  readonly host: Host;
  readonly secret: string;
  readonly snippets: readonly Snippet[];
  readonly created: boolean;
}): SafeHtml {
  return html`<h1>${created ? `Host ${host.fqdn} created` : `New update secret for ${host.fqdn}`}</h1>
<div class="notice warn" role="alert">This secret is shown only now. Store it in the client configuration before you leave this page.</div>
<div class="card">
<div class="field"><span>Update username</span><code id="update-username" class="secret">${host.updateUsername}</code></div>
<div class="field"><span>Update secret</span><code id="update-secret" class="secret">${secret}</code>
<div class="actions"><button type="button" data-copy="update-secret">Copy secret</button></div></div>
</div>
<h2>Client configuration</h2>
${snippets.map(
  (
    snippet,
  ) => html`<details class="card"${snippet.id === "curl" ? html` open` : ""}><summary>${snippet.title}</summary>
<p class="muted">${snippet.description}</p>
<pre id="snippet-${snippet.id}" tabindex="0" aria-label="${snippet.title} configuration">${snippet.content}</pre>
<button type="button" data-copy="snippet-${snippet.id}">Copy</button></details>`,
)}
<p><a class="button primary" href="/hosts/${host.id}">Done</a></p>`;
}

// --- CNAMEs --------------------------------------------------------------------

export function cnameListBody({
  cnames,
  hosts,
  domains,
  form,
  csrfToken,
  isAdmin,
}: {
  readonly cnames: readonly Cname[];
  readonly hosts: readonly Host[];
  readonly domains: readonly ManagedDomain[];
  readonly form: FormState;
  readonly csrfToken: string;
  readonly isAdmin: boolean;
}): SafeHtml {
  // Every CNAME points to an existing host (foreign key).
  const target = new Map(hosts.map((host) => [host.id, host]));
  return html`<h1>CNAMEs</h1>
${
  cnames.length === 0
    ? emptyState("No CNAMEs yet.")
    : html`<div class="table-wrap" tabindex="0" role="region" aria-label="CNAMEs"><table><thead><tr><th>Name</th><th>Points to</th><th>TTL</th>${isAdmin ? html`<th></th>` : ""}</tr></thead><tbody>
${cnames.map((cname) => {
  const host = target.get(cname.targetHostId) as Host;
  return html`<tr><td><code>${cname.fqdn}</code></td><td><a href="/hosts/${host.id}">${host.fqdn}</a></td><td>${cname.ttl} s</td>${
    isAdmin
      ? html`<td>${postButton({ action: `/cnames/${cname.id}/delete`, csrfToken, label: "Delete", kind: "danger", confirm: `Delete ${cname.fqdn}?` })}</td>`
      : ""
  }</tr>`;
})}
</tbody></table></div>`
}
${
  isAdmin
    ? html`<h2>New CNAME</h2>
${formError(form)}
${
  hosts.length === 0
    ? emptyState("Create a host first; a CNAME points to a host.")
    : html`<form class="stack card" method="post" action="/cnames">
${csrfInput(csrfToken)}
${field({ name: "hostname", label: "Name", form, required: true, hint: "One label, e.g. www" })}
${select({ name: "domainId", label: "Domain", form, options: domains.map((d) => ({ value: String(d.id), label: d.fqdn })) })}
${select({ name: "targetHostId", label: "Points to", form, options: hosts.map((h) => ({ value: String(h.id), label: h.fqdn })) })}
${field({ name: "ttl", label: "TTL (seconds)", form, type: "number", min: MIN_TTL, max: MAX_TTL, hint: "Empty for the domain default" })}
<div class="actions"><button type="submit" class="primary">Create CNAME</button></div>
</form>`
}`
    : ""
}`;
}

// --- domains -------------------------------------------------------------------

export function domainListBody({
  domains,
  csrfToken,
}: {
  readonly domains: readonly ManagedDomain[];
  readonly csrfToken: string;
}): SafeHtml {
  return html`<div class="page-header"><h1>Domains</h1><a class="button primary" href="/domains/new">New domain</a></div>
${
  domains.length === 0
    ? emptyState("No domains yet. A domain says in which DNS zone the host records are written.")
    : html`<div class="table-wrap" tabindex="0" role="region" aria-label="Domains"><table><thead><tr><th>Domain</th><th>Zone</th><th>Provider</th><th>Default TTL</th><th>Wildcards</th><th></th></tr></thead><tbody>
${domains.map(
  (
    domain,
  ) => html`<tr><td><code>${domain.fqdn}</code></td><td><code>${domain.zone}</code></td><td>${domain.provider}</td><td>${domain.defaultTtl} s</td><td>${domain.allowWildcard ? "yes" : "no"}</td>
<td><div class="actions"><a href="/domains/${domain.id}/edit">Edit</a>${postButton({ action: `/domains/${domain.id}/delete`, csrfToken, label: "Delete", kind: "danger", confirm: `Delete ${domain.fqdn}?` })}</div></td></tr>`,
)}
</tbody></table></div>`
}`;
}

export function domainFormBody({
  form,
  csrfToken,
  domain,
}: {
  readonly form: FormState;
  readonly csrfToken: string;
  /** `null` for a new domain. */
  readonly domain: ManagedDomain | null;
}): SafeHtml {
  return html`<h1>${domain === null ? "New domain" : `Edit ${domain.fqdn}`}</h1>
${formError(form)}
<form class="stack card" method="post" action="${domain === null ? "/domains" : `/domains/${domain.id}`}">
${csrfInput(csrfToken)}
${
  domain === null
    ? html`${field({ name: "fqdn", label: "Domain", form, required: true, placeholder: "dyndns.example.com", hint: "Hosts get names below it, e.g. home.dyndns.example.com" })}
${field({ name: "zone", label: "DNS zone", form, required: true, placeholder: "example.com", hint: "The zone at the DNS provider that contains the domain" })}`
    : html`<p class="muted">Zone <code>${domain.zone}</code>; domain and zone cannot be changed.</p>`
}
${select({
  name: "provider",
  label: "DNS provider",
  form,
  options: [
    { value: "hetzner", label: "Hetzner Cloud DNS" },
    { value: "dry-run", label: "Dry run (only log changes)" },
  ],
  hint:
    domain === null
      ? undefined
      : "After a change, the records are written at the new provider; those at the old provider stay and must be removed there by hand.",
})}
${field({ name: "defaultTtl", label: "Default TTL (seconds)", form, type: "number", min: MIN_TTL, max: MAX_TTL, required: true })}
${checkbox({ name: "allowWildcard", label: "Wildcards: every host and CNAME also gets *.<name>", form })}
<div class="actions"><button type="submit" class="primary">${domain === null ? "Create domain" : "Save"}</button> <a href="/domains">Cancel</a></div>
</form>`;
}

// --- update log ----------------------------------------------------------------

export function updateTable(
  entries: readonly UpdateLogEntry[],
  hostNames: ReadonlyMap<number, string>,
): SafeHtml {
  return html`<div class="table-wrap" tabindex="0" role="region" aria-label="Update log"><table><thead><tr><th>Time</th><th>Host</th><th>Result</th><th>Sent</th><th>Caller</th><th class="hide-small">Client</th></tr></thead><tbody>
${entries.map(
  (entry) => html`<tr><td>${time(entry.at)}</td><td>${
    entry.hostId === null
      ? html`<span class="muted">–</span>`
      : html`<a href="/hosts/${entry.hostId}">${hostNames.get(entry.hostId) ?? `#${entry.hostId}`}</a>`
  }</td><td>${resultBadge(entry.result)} <span class="muted">${entry.message}</span></td>
<td>${[entry.sentIpv4, entry.sentIpv6].filter((ip) => ip !== null).map((ip, i) => html`${i > 0 ? html`<br>` : ""}<code>${ip}</code>`)}</td>
<td><code>${entry.callerIp ?? ""}</code></td><td class="hide-small">${entry.userAgent ?? ""}</td></tr>`,
)}
</tbody></table></div>`;
}

export function updateLogBody({
  entries,
  hosts,
  hostId,
  result,
  nextBeforeId,
}: {
  readonly entries: readonly UpdateLogEntry[];
  readonly hosts: readonly Host[];
  readonly hostId: number | undefined;
  readonly result: UpdateLogResult | undefined;
  /** Set when there may be older entries. */
  readonly nextBeforeId: number | undefined;
}): SafeHtml {
  const names = new Map(hosts.map((host) => [host.id, host.fqdn]));
  const filter = (params: Record<string, string | number | undefined>) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) query.set(key, String(value));
    }
    return `/updates?${query}`;
  };
  return html`<h1>Update log</h1>
<form method="get" action="/updates" class="card actions">
<label>Host <select name="host"><option value="">All hosts</option>${hosts.map(
    (host) =>
      html`<option value="${host.id}"${host.id === hostId ? html` selected` : ""}>${host.fqdn}</option>`,
  )}</select></label>
<label>Result <select name="result"><option value="">All results</option>${UPDATE_RESULTS.map(
    (value) =>
      html`<option value="${value}"${value === result ? html` selected` : ""}>${value}</option>`,
  )}</select></label>
<button type="submit">Filter</button>
</form>
${entries.length === 0 ? emptyState("No matching update requests.") : updateTable(entries, names)}
${
  nextBeforeId === undefined
    ? ""
    : html`<p><a class="button" href="${filter({ host: hostId, result, before: nextBeforeId })}">Older entries</a></p>`
}`;
}
