/** Admin UI routes: dashboard, hosts, CNAMEs, domains and the update log. */
import { type Context, Hono } from "hono";
import { isAdmin } from "../../application/actor.js";
import { type DomainService, TTL_MESSAGE } from "../../application/domain-service.js";
import { ValidationError } from "../../application/errors.js";
import {
  type HostService,
  type HostUpdate,
  SECRET_COPY_MESSAGES,
} from "../../application/host-service.js";
import type { UserService } from "../../application/user-service.js";
import type { Host, ManagedDomain, UpdateLogResult } from "../../domain/entities.js";
import { configSnippets } from "../../domain/snippets.js";
import { updateScripts } from "../../domain/update-scripts.js";
import type { WebEnv } from "../session.js";
import { formValues, intValue, type NavKey, type Ui } from "../ui.js";
import type { FormState } from "../views/components.js";
import type { SafeHtml } from "../views/html.js";
import {
  cnameListBody,
  configurationFormBody,
  dashboardBody,
  domainFormBody,
  domainListBody,
  hostDetailBody,
  hostFormBody,
  hostListBody,
  type SecretPageMode,
  secretBody,
  UPDATE_RESULTS,
  updateLogBody,
} from "../views/pages.js";

export interface AdminRouteOptions {
  readonly ui: Ui;
  readonly hosts: HostService;
  readonly domains: DomainService;
  readonly users: UserService;
  /** Public base URL, for the client configuration snippets. */
  readonly baseUrl: string;
}

export const UPDATE_LOG_PAGE_SIZE = 50;

const checked = (values: Record<string, string>, name: string) => values[name] === "on";
const text = (values: Record<string, string>, name: string) => values[name] ?? "";
/** The numeric `:id` of the path; 0 (never an id) for anything else. */
const idParam = (c: Context<WebEnv>) => intValue(c.req.param("id")) ?? 0;
/** An optional owner from a select: empty means none. */
const ownerValue = (value: string) => (value === "" ? null : (intValue(value) ?? 0));
const flag = (value: boolean) => (value ? "on" : "");

/** An optional whole number from a form; empty means "not given". */
function optionalNumber(
  value: string | undefined,
  field: string,
  message: string,
): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const number = intValue(value);
  if (number === undefined) throw new ValidationError(message, { field });
  return number;
}

function failedForm(values: Record<string, string>, error: ValidationError): FormState {
  return error.field === undefined
    ? { values, errors: {}, formError: error.message }
    : { values, errors: { [error.field]: error.message } };
}

export function createAdminRoutes({
  ui,
  hosts,
  domains,
  users,
  baseUrl,
}: AdminRouteOptions): Hono<WebEnv> {
  const app = new Hono<WebEnv>();

  /** Runs a handler and turns "not allowed"/"not found" into pages. */
  const guarded =
    (handler: (c: Context<WebEnv>) => Response | Promise<Response>) =>
    async (c: Context<WebEnv>) => {
      try {
        return await handler(c);
      } catch (error) {
        return ui.errorPage(c, error);
      }
    };

  const page = (c: Context<WebEnv>, active: NavKey, title: string, body: SafeHtml, status?: 422) =>
    ui.render(c, { title, body, active, ...(status === undefined ? {} : { status }) });

  const domainList = (c: Context<WebEnv>): ManagedDomain[] =>
    isAdmin(ui.actor(c)) ? domains.list(ui.actor(c)) : [];
  const ownerList = (c: Context<WebEnv>) =>
    isAdmin(ui.actor(c))
      ? users.list(ui.actor(c)).map((u) => ({ id: u.id, username: u.username }))
      : [];

  // --- dashboard -----------------------------------------------------------------

  app.get(
    "/",
    ...ui.view,
    guarded((c) => {
      const actor = ui.actor(c);
      const visible = hosts.list(actor);
      return page(
        c,
        "dashboard",
        "Dashboard",
        dashboardBody({
          hosts: visible,
          failed: hosts.failedSyncs(actor),
          recent: hosts.updateLog(actor, { limit: 10 }),
          hostNames: new Map(visible.map((host) => [host.id, host.fqdn])),
        }),
      );
    }),
  );

  // --- hosts ---------------------------------------------------------------------

  app.get(
    "/hosts",
    ...ui.view,
    guarded((c) => {
      const actor = ui.actor(c);
      const search = c.req.query("q") ?? "";
      const list = hosts.list(actor, search);
      const sync = new Map(list.map((host) => [host.fqdn, hosts.syncStatus(actor, host.id)]));
      return page(
        c,
        "hosts",
        "Hosts",
        hostListBody({ hosts: list, search, isAdmin: isAdmin(actor), sync }),
      );
    }),
  );

  const hostForm = (c: Context<WebEnv>, form: FormState, host: Host | null, status?: 422) =>
    page(
      c,
      "hosts",
      host === null ? "New host" : `Edit ${host.fqdn}`,
      hostFormBody({
        form,
        csrfToken: ui.auth(c).session.csrfToken,
        domains: domainList(c),
        owners: ownerList(c),
        host,
        isAdmin: isAdmin(ui.actor(c)),
      }),
      status,
    );

  app.get(
    "/hosts/new",
    ...ui.view,
    guarded((c) => {
      const available = domains.list(ui.actor(c));
      if (available.length === 0) {
        return ui.redirect(c, "/domains/new", "Create a domain first; hosts live in a domain.");
      }
      return hostForm(
        c,
        { values: { ipv4Enabled: "on", ipv6Enabled: "on", enabled: "on" }, errors: {} },
        null,
      );
    }),
  );

  app.post(
    "/hosts",
    ...ui.mutate,
    guarded(async (c) => {
      const values = await formValues(c);
      try {
        const owner = text(values, "ownerUserId");
        const ttl = optionalNumber(values["ttl"], "ttl", TTL_MESSAGE);
        const updateUsername = text(values, "updateUsername").trim();
        const { host, secret } = await hosts.create(ui.actor(c), {
          domainId: intValue(values["domainId"]) ?? 0,
          hostname: text(values, "hostname"),
          ...(ttl === undefined ? {} : { ttl }),
          ...(updateUsername === "" ? {} : { updateUsername }),
          ipv4Enabled: checked(values, "ipv4Enabled"),
          ipv6Enabled: checked(values, "ipv6Enabled"),
          allowPrivateIps: checked(values, "allowPrivateIps"),
          enabled: checked(values, "enabled"),
          ownerUserId: ownerValue(owner),
          description: text(values, "description"),
        });
        return secretPage(c, host, secret, "created");
      } catch (error) {
        if (!(error instanceof ValidationError)) throw error;
        return hostForm(c, failedForm(values, error), null, 422);
      }
    }),
  );

  const secretPage = (c: Context<WebEnv>, host: Host, secret: string, mode: SecretPageMode) =>
    page(
      c,
      "hosts",
      host.fqdn,
      secretBody({
        host,
        secret,
        mode,
        canShowAgain: hosts.secretCopyStatus(hosts.get(ui.actor(c), host.id)) === "available",
        scripts: updateScripts({
          baseUrl,
          fqdn: host.fqdn,
          username: host.updateUsername,
          secret,
          ipv4: host.ipv4Enabled,
          ipv6: host.ipv6Enabled,
        }),
        snippets: configSnippets({
          baseUrl,
          fqdn: host.fqdn,
          username: host.updateUsername,
          secret,
        }),
      }),
    );

  const configurationForm = (c: Context<WebEnv>, host: Host, form: FormState, status?: 422) => {
    const copy = hosts.secretCopyStatus(host);
    return page(
      c,
      "hosts",
      `Client configuration for ${host.fqdn}`,
      configurationFormBody({
        host,
        unavailable: copy === "available" ? null : SECRET_COPY_MESSAGES[copy],
        form,
        csrfToken: ui.auth(c).session.csrfToken,
      }),
      status,
    );
  };

  app.get(
    "/hosts/:id",
    ...ui.view,
    guarded((c) => {
      const actor = ui.actor(c);
      const host = hosts.get(actor, idParam(c));
      return page(
        c,
        "hosts",
        host.fqdn,
        hostDetailBody({
          host,
          sync: hosts.syncStatus(actor, host.id),
          updates: hosts.updateLog(actor, { hostId: host.id, limit: 20 }),
          cnames: hosts.listCnames(actor).filter((cname) => cname.targetHostId === host.id),
          isAdmin: isAdmin(actor),
          csrfToken: ui.auth(c).session.csrfToken,
        }),
      );
    }),
  );

  const hostValues = (host: Host): Record<string, string> => ({
    ttl: String(host.ttl),
    updateUsername: host.updateUsername,
    ipv4Enabled: flag(host.ipv4Enabled),
    ipv6Enabled: flag(host.ipv6Enabled),
    allowPrivateIps: flag(host.allowPrivateIps),
    enabled: flag(host.enabled),
    ownerUserId: host.ownerUserId === null ? "" : String(host.ownerUserId),
    description: host.description,
  });

  app.get(
    "/hosts/:id/edit",
    ...ui.view,
    guarded((c) => {
      const host = hosts.get(ui.actor(c), idParam(c));
      return hostForm(c, { values: hostValues(host), errors: {} }, host);
    }),
  );

  app.post(
    "/hosts/:id",
    ...ui.mutate,
    guarded(async (c) => {
      const actor = ui.actor(c);
      const host = hosts.get(actor, idParam(c));
      const values = await formValues(c);
      try {
        const ttl = optionalNumber(values["ttl"], "ttl", TTL_MESSAGE);
        const update: HostUpdate = {
          ...(ttl === undefined ? {} : { ttl }),
          ipv4Enabled: checked(values, "ipv4Enabled"),
          ipv6Enabled: checked(values, "ipv6Enabled"),
          enabled: checked(values, "enabled"),
          description: text(values, "description"),
        };
        const owner = text(values, "ownerUserId");
        hosts.update(
          actor,
          host.id,
          isAdmin(actor)
            ? {
                ...update,
                updateUsername: text(values, "updateUsername"),
                allowPrivateIps: checked(values, "allowPrivateIps"),
                ownerUserId: ownerValue(owner),
              }
            : update,
        );
        return ui.redirect(c, `/hosts/${host.id}`, "The host was saved.");
      } catch (error) {
        if (!(error instanceof ValidationError)) throw error;
        return hostForm(c, failedForm(values, error), host, 422);
      }
    }),
  );

  app.post(
    "/hosts/:id/secret",
    ...ui.mutate,
    guarded(async (c) => {
      const actor = ui.actor(c);
      const host = hosts.get(actor, idParam(c));
      const secret = await hosts.regenerateSecret(actor, host.id);
      return secretPage(c, host, secret, "regenerated");
    }),
  );

  app.get(
    "/hosts/:id/configuration",
    ...ui.view,
    guarded((c) =>
      configurationForm(c, hosts.get(ui.actor(c), idParam(c)), { values: {}, errors: {} }),
    ),
  );

  app.post(
    "/hosts/:id/configuration",
    ...ui.mutate,
    guarded(async (c) => {
      const actor = ui.actor(c);
      const host = hosts.get(actor, idParam(c));
      const values = await formValues(c);
      try {
        const secret = await hosts.revealSecret(actor, host.id, text(values, "password"));
        return secretPage(c, host, secret, "shown");
      } catch (error) {
        if (!(error instanceof ValidationError)) throw error;
        return configurationForm(c, host, failedForm(values, error), 422);
      }
    }),
  );

  app.post(
    "/hosts/:id/delete",
    ...ui.mutate,
    guarded((c) => {
      const actor = ui.actor(c);
      const host = hosts.get(actor, idParam(c));
      hosts.delete(actor, host.id);
      return ui.redirect(c, "/hosts", `${host.fqdn} was deleted.`);
    }),
  );

  // --- CNAMEs --------------------------------------------------------------------

  const cnamePage = (c: Context<WebEnv>, form: FormState, status?: 422) => {
    const actor = ui.actor(c);
    return page(
      c,
      "cnames",
      "CNAMEs",
      cnameListBody({
        cnames: hosts.listCnames(actor),
        hosts: hosts.list(actor),
        domains: domainList(c),
        form,
        csrfToken: ui.auth(c).session.csrfToken,
        isAdmin: isAdmin(actor),
      }),
      status,
    );
  };

  app.get(
    "/cnames",
    ...ui.view,
    guarded((c) => cnamePage(c, { values: {}, errors: {} })),
  );

  app.post(
    "/cnames",
    ...ui.mutate,
    guarded(async (c) => {
      const values = await formValues(c);
      try {
        const ttl = optionalNumber(values["ttl"], "ttl", TTL_MESSAGE);
        const cname = hosts.createCname(ui.actor(c), {
          domainId: intValue(values["domainId"]) ?? 0,
          hostname: text(values, "hostname"),
          targetHostId: intValue(values["targetHostId"]) ?? 0,
          ...(ttl === undefined ? {} : { ttl }),
        });
        return ui.redirect(c, "/cnames", `${cname.fqdn} was created.`);
      } catch (error) {
        if (!(error instanceof ValidationError)) throw error;
        return cnamePage(c, failedForm(values, error), 422);
      }
    }),
  );

  app.post(
    "/cnames/:id/delete",
    ...ui.mutate,
    guarded((c) => {
      hosts.deleteCname(ui.actor(c), idParam(c));
      return ui.redirect(c, "/cnames", "The CNAME was deleted.");
    }),
  );

  // --- domains -------------------------------------------------------------------

  app.get(
    "/domains",
    ...ui.view,
    guarded((c) =>
      page(
        c,
        "domains",
        "Domains",
        domainListBody({
          domains: domains.list(ui.actor(c)),
          csrfToken: ui.auth(c).session.csrfToken,
        }),
      ),
    ),
  );

  const domainForm = (
    c: Context<WebEnv>,
    form: FormState,
    domain: ManagedDomain | null,
    status?: 422,
  ) =>
    page(
      c,
      "domains",
      domain === null ? "New domain" : `Edit ${domain.fqdn}`,
      domainFormBody({ form, csrfToken: ui.auth(c).session.csrfToken, domain }),
      status,
    );

  app.get(
    "/domains/new",
    ...ui.view,
    guarded((c) => {
      domains.list(ui.actor(c));
      return domainForm(c, { values: { provider: "hetzner", defaultTtl: "60" }, errors: {} }, null);
    }),
  );

  app.post(
    "/domains",
    ...ui.mutate,
    guarded(async (c) => {
      const values = await formValues(c);
      try {
        const domain = domains.create(ui.actor(c), {
          fqdn: text(values, "fqdn"),
          zone: text(values, "zone"),
          provider: text(values, "provider"),
          defaultTtl: optionalNumber(values["defaultTtl"], "defaultTtl", TTL_MESSAGE) ?? 0,
          allowWildcard: checked(values, "allowWildcard"),
        });
        return ui.redirect(c, "/domains", `${domain.fqdn} was created.`);
      } catch (error) {
        if (!(error instanceof ValidationError)) throw error;
        return domainForm(c, failedForm(values, error), null, 422);
      }
    }),
  );

  app.get(
    "/domains/:id/edit",
    ...ui.view,
    guarded((c) => {
      const domain = domains.get(ui.actor(c), idParam(c));
      return domainForm(
        c,
        {
          values: {
            provider: domain.provider,
            defaultTtl: String(domain.defaultTtl),
            allowWildcard: flag(domain.allowWildcard),
          },
          errors: {},
        },
        domain,
      );
    }),
  );

  app.post(
    "/domains/:id",
    ...ui.mutate,
    guarded(async (c) => {
      const actor = ui.actor(c);
      const domain = domains.get(actor, idParam(c));
      const values = await formValues(c);
      try {
        domains.update(actor, domain.id, {
          provider: text(values, "provider"),
          defaultTtl: optionalNumber(values["defaultTtl"], "defaultTtl", TTL_MESSAGE) ?? 0,
          allowWildcard: checked(values, "allowWildcard"),
        });
        return ui.redirect(c, "/domains", `${domain.fqdn} was saved.`);
      } catch (error) {
        if (!(error instanceof ValidationError)) throw error;
        return domainForm(c, failedForm(values, error), domain, 422);
      }
    }),
  );

  app.post(
    "/domains/:id/delete",
    ...ui.mutate,
    guarded((c) => {
      const actor = ui.actor(c);
      const domain = domains.get(actor, idParam(c));
      try {
        domains.delete(actor, domain.id);
      } catch (error) {
        if (!(error instanceof ValidationError)) throw error;
        return ui.redirect(c, "/domains", `${domain.fqdn} was not deleted: ${error.message}.`);
      }
      return ui.redirect(c, "/domains", `${domain.fqdn} was deleted.`);
    }),
  );

  // --- update log ----------------------------------------------------------------

  app.get(
    "/updates",
    ...ui.view,
    guarded((c) => {
      const actor = ui.actor(c);
      const hostId = intValue(c.req.query("host"));
      const resultParam = c.req.query("result");
      const result = (UPDATE_RESULTS as readonly string[]).includes(resultParam ?? "")
        ? (resultParam as UpdateLogResult)
        : undefined;
      const beforeId = intValue(c.req.query("before"));
      const entries = hosts.updateLog(actor, {
        limit: UPDATE_LOG_PAGE_SIZE,
        ...(hostId === undefined ? {} : { hostId }),
        ...(result === undefined ? {} : { result }),
        ...(beforeId === undefined ? {} : { beforeId }),
      });
      return page(
        c,
        "updates",
        "Update log",
        updateLogBody({
          entries,
          hosts: hosts.list(actor),
          hostId,
          result,
          nextBeforeId: entries.length === UPDATE_LOG_PAGE_SIZE ? entries.at(-1)?.id : undefined,
        }),
      );
    }),
  );

  return app;
}
