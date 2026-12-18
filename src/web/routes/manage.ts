/** Admin UI routes for webhooks, users, the audit log, the profile and the settings. */
import { type Context, Hono } from "hono";
import { requireAdmin } from "../../application/actor.js";
import type { AuthService } from "../../application/auth-service.js";
import { DuplicateError, ValidationError } from "../../application/errors.js";
import type { TotpSetup, TwoFactorService } from "../../application/two-factor-service.js";
import type { UserService } from "../../application/user-service.js";
import {
  ALL_EVENTS,
  SUBSCRIBABLE_EVENT_TYPES,
  type WebhookService,
} from "../../application/webhook-service.js";
import type { User, Webhook } from "../../domain/entities.js";
import type { Role } from "../../domain/users.js";
import type { WebEnv } from "../session.js";
import { formValues, intValue, type NavKey, type Ui } from "../ui.js";
import type { FormState } from "../views/components.js";
import type { SafeHtml } from "../views/html.js";
import {
  auditBody,
  eventField,
  profileBody,
  recoveryCodesBody,
  type SettingsGroup,
  settingsBody,
  temporaryPasswordBody,
  twoFactorSetupBody,
  userFormBody,
  userListBody,
  webhookDetailBody,
  webhookFormBody,
  webhookListBody,
  webhookSecretBody,
} from "../views/manage-pages.js";

export interface ManageRouteOptions {
  readonly ui: Ui;
  readonly auth: AuthService;
  readonly users: UserService;
  readonly webhooks: WebhookService;
  readonly twoFactor: TwoFactorService;
  /** The configuration in effect, without secrets. */
  readonly settings: readonly SettingsGroup[];
}

export const AUDIT_PAGE_SIZE = 50;
export const DELIVERY_LIMIT = 50;
/** Keeps the audit offset a safe integer (SQLite rejects anything larger). */
const MAX_AUDIT_PAGE = Math.floor(Number.MAX_SAFE_INTEGER / AUDIT_PAGE_SIZE);

const text = (values: Record<string, string>, name: string) => values[name] ?? "";
const checked = (values: Record<string, string>, name: string) => values[name] === "on";
const flag = (value: boolean) => (value ? "on" : "");
const idParam = (c: Context<WebEnv>) => intValue(c.req.param("id")) ?? 0;

function failedForm(values: Record<string, string>, error: ValidationError): FormState {
  return error.field === undefined
    ? { values, errors: {}, formError: error.message }
    : { values, errors: { [error.field]: error.message } };
}

/** The form with the error of a rejected user change; rethrows anything else. */
function failedUserForm(values: Record<string, string>, error: unknown): FormState {
  if (error instanceof ValidationError) return failedForm(values, error);
  if (error instanceof DuplicateError) return { values, errors: {}, formError: error.message };
  throw error;
}

const EVENT_FILTERS: readonly string[] = [ALL_EVENTS, ...SUBSCRIBABLE_EVENT_TYPES];

function webhookValues(webhook: Webhook): Record<string, string> {
  const values: Record<string, string> = {
    name: webhook.name,
    url: webhook.url,
    active: flag(webhook.active),
  };
  for (const type of webhook.eventTypes) {
    values[eventField(type)] = "on";
  }
  return values;
}

function webhookInput(values: Record<string, string>) {
  return {
    name: text(values, "name"),
    url: text(values, "url"),
    eventTypes: EVENT_FILTERS.filter((type) => checked(values, eventField(type))),
    active: checked(values, "active"),
  };
}

export function createManageRoutes({
  ui,
  auth,
  users,
  webhooks,
  twoFactor,
  settings,
}: ManageRouteOptions): Hono<WebEnv> {
  const app = new Hono<WebEnv>();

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
  const csrf = (c: Context<WebEnv>) => ui.auth(c).session.csrfToken;

  // --- webhooks ------------------------------------------------------------------

  app.get(
    "/webhooks",
    ...ui.view,
    guarded((c) =>
      page(
        c,
        "webhooks",
        "Webhooks",
        webhookListBody({
          webhooks: webhooks.list(ui.actor(c)),
          canStoreSecrets: webhooks.canStoreSecrets,
        }),
      ),
    ),
  );

  const webhookForm = (
    c: Context<WebEnv>,
    form: FormState,
    webhook: Webhook | null,
    status?: 422,
  ) =>
    page(
      c,
      "webhooks",
      webhook === null ? "New webhook" : `Edit ${webhook.name}`,
      webhookFormBody({ form, csrfToken: csrf(c), webhook }),
      status,
    );

  app.get(
    "/webhooks/new",
    ...ui.view,
    guarded((c) => {
      requireAdmin(ui.actor(c));
      return webhookForm(
        c,
        { values: { active: "on", [eventField("host.ip_changed")]: "on" }, errors: {} },
        null,
      );
    }),
  );

  app.post(
    "/webhooks",
    ...ui.mutate,
    guarded(async (c) => {
      const values = await formValues(c);
      try {
        const { webhook, secret } = webhooks.create(ui.actor(c), webhookInput(values));
        return page(
          c,
          "webhooks",
          webhook.name,
          webhookSecretBody({ webhook, secret, created: true }),
        );
      } catch (error) {
        if (!(error instanceof ValidationError)) throw error;
        return webhookForm(c, failedForm(values, error), null, 422);
      }
    }),
  );

  app.get(
    "/webhooks/:id",
    ...ui.view,
    guarded((c) => {
      const actor = ui.actor(c);
      const webhook = webhooks.get(actor, idParam(c));
      return page(
        c,
        "webhooks",
        webhook.name,
        webhookDetailBody({
          webhook,
          deliveries: webhooks.deliveries(actor, webhook.id, DELIVERY_LIMIT),
          csrfToken: csrf(c),
          canStoreSecrets: webhooks.canStoreSecrets,
        }),
      );
    }),
  );

  app.get(
    "/webhooks/:id/edit",
    ...ui.view,
    guarded((c) => {
      const webhook = webhooks.get(ui.actor(c), idParam(c));
      return webhookForm(c, { values: webhookValues(webhook), errors: {} }, webhook);
    }),
  );

  app.post(
    "/webhooks/:id",
    ...ui.mutate,
    guarded(async (c) => {
      const actor = ui.actor(c);
      const webhook = webhooks.get(actor, idParam(c));
      const values = await formValues(c);
      try {
        webhooks.update(actor, webhook.id, webhookInput(values));
        return ui.redirect(c, `/webhooks/${webhook.id}`, "The webhook was saved.");
      } catch (error) {
        if (!(error instanceof ValidationError)) throw error;
        return webhookForm(c, failedForm(values, error), webhook, 422);
      }
    }),
  );

  app.post(
    "/webhooks/:id/secret",
    ...ui.mutate,
    guarded((c) => {
      const actor = ui.actor(c);
      const webhook = webhooks.get(actor, idParam(c));
      if (!webhooks.canStoreSecrets) {
        return ui.redirect(
          c,
          `/webhooks/${webhook.id}`,
          "No new secret was created: DDNS_APP_SECRET is not set.",
        );
      }
      const secret = webhooks.rotateSecret(actor, webhook.id);
      return page(
        c,
        "webhooks",
        webhook.name,
        webhookSecretBody({ webhook, secret, created: false }),
      );
    }),
  );

  app.post(
    "/webhooks/:id/test",
    ...ui.mutate,
    guarded(async (c) => {
      const actor = ui.actor(c);
      const delivery = await webhooks.sendTest(actor, idParam(c));
      return ui.redirect(
        c,
        `/webhooks/${delivery.webhookId}`,
        delivery.status === "delivered"
          ? "The test event was delivered."
          : `The test event was not accepted: ${delivery.error ?? `HTTP ${delivery.httpStatus}`}.`,
      );
    }),
  );

  app.post(
    "/webhooks/:id/redeliver",
    ...ui.mutate,
    guarded(async (c) => {
      const values = await formValues(c);
      const delivery = await webhooks.redeliver(ui.actor(c), idParam(c), text(values, "eventId"));
      return ui.redirect(
        c,
        `/webhooks/${delivery.webhookId}`,
        delivery.status === "delivered"
          ? "The event was delivered again."
          : `The event was not accepted: ${delivery.error ?? `HTTP ${delivery.httpStatus}`}.`,
      );
    }),
  );

  app.post(
    "/webhooks/:id/delete",
    ...ui.mutate,
    guarded((c) => {
      const actor = ui.actor(c);
      const webhook = webhooks.get(actor, idParam(c));
      webhooks.delete(actor, webhook.id);
      return ui.redirect(c, "/webhooks", `The webhook ${webhook.name} was deleted.`);
    }),
  );

  // --- users ---------------------------------------------------------------------

  app.get(
    "/users",
    ...ui.view,
    guarded((c) => page(c, "users", "Users", userListBody({ users: users.list(ui.actor(c)) }))),
  );

  const userForm = (c: Context<WebEnv>, form: FormState, user: User | null, status?: 422) =>
    page(
      c,
      "users",
      user === null ? "New user" : user.username,
      userFormBody({ form, csrfToken: csrf(c), user }),
      status,
    );

  app.get(
    "/users/new",
    ...ui.view,
    guarded((c) => {
      requireAdmin(ui.actor(c));
      return userForm(c, { values: { role: "user" }, errors: {} }, null);
    }),
  );

  app.post(
    "/users",
    ...ui.mutate,
    guarded(async (c) => {
      const values = await formValues(c);
      try {
        const { user, temporaryPassword } = await users.create(ui.actor(c), {
          username: text(values, "username"),
          email: text(values, "email"),
          role: text(values, "role") as Role,
        });
        return page(
          c,
          "users",
          user.username,
          temporaryPasswordBody({ user, password: temporaryPassword, created: true }),
        );
      } catch (error) {
        return userForm(c, failedUserForm(values, error), null, 422);
      }
    }),
  );

  app.get(
    "/users/:id",
    ...ui.view,
    guarded((c) => {
      const user = users.get(ui.actor(c), idParam(c));
      return userForm(
        c,
        {
          values: {
            email: user.email ?? "",
            role: user.role,
            disabled: flag(user.disabledAt !== null),
          },
          errors: {},
        },
        user,
      );
    }),
  );

  app.post(
    "/users/:id",
    ...ui.mutate,
    guarded(async (c) => {
      const actor = ui.actor(c);
      const user = users.get(actor, idParam(c));
      const values = await formValues(c);
      try {
        users.update(actor, user.id, {
          email: text(values, "email"),
          role: text(values, "role") as Role,
          disabled: checked(values, "disabled"),
        });
        return ui.redirect(c, "/users", `${user.username} was saved.`);
      } catch (error) {
        return userForm(c, failedUserForm(values, error), user, 422);
      }
    }),
  );

  app.post(
    "/users/:id/password",
    ...ui.mutate,
    guarded(async (c) => {
      const actor = ui.actor(c);
      const user = users.get(actor, idParam(c));
      const password = await users.resetPassword(actor, user.id);
      return page(
        c,
        "users",
        user.username,
        temporaryPasswordBody({ user, password, created: false }),
      );
    }),
  );

  app.post(
    "/users/:id/delete",
    ...ui.mutate,
    guarded((c) => {
      const actor = ui.actor(c);
      const user = users.get(actor, idParam(c));
      try {
        users.delete(actor, user.id);
      } catch (error) {
        if (!(error instanceof ValidationError)) throw error;
        return ui.redirect(
          c,
          `/users/${user.id}`,
          `${user.username} was not deleted: ${error.message}.`,
        );
      }
      return ui.redirect(c, "/users", `${user.username} was deleted.`);
    }),
  );

  // --- audit log -----------------------------------------------------------------

  app.get(
    "/audit",
    ...ui.view,
    guarded((c) => {
      const actor = ui.actor(c);
      const pageNumber = Math.min(Math.max(intValue(c.req.query("page")) ?? 1, 1), MAX_AUDIT_PAGE);
      const entries = users.auditLog(actor, {
        limit: AUDIT_PAGE_SIZE + 1,
        offset: (pageNumber - 1) * AUDIT_PAGE_SIZE,
      });
      return page(
        c,
        "audit",
        "Audit log",
        auditBody({
          entries: entries.slice(0, AUDIT_PAGE_SIZE),
          page: pageNumber,
          hasMore: entries.length > AUDIT_PAGE_SIZE,
        }),
      );
    }),
  );

  // --- profile -------------------------------------------------------------------

  app.get(
    "/account",
    ...ui.view,
    guarded((c) => {
      const signedIn = ui.auth(c);
      return page(
        c,
        "account",
        "Profile",
        profileBody({
          user: signedIn.user,
          sessions: auth.sessionsOf(signedIn),
          currentIdHash: signedIn.session.idHash,
          csrfToken: signedIn.session.csrfToken,
          twoFactor: twoFactor.status(signedIn.user),
        }),
      );
    }),
  );

  app.post(
    "/account/sessions/end",
    ...ui.mutate,
    guarded(async (c) => {
      const values = await formValues(c);
      const ended = auth.revokeSession(ui.auth(c), text(values, "session"), c.get("clientIp"));
      return ui.redirect(
        c,
        "/account",
        ended ? "The session was ended." : "The session had ended already.",
      );
    }),
  );

  // --- two-factor sign-in ---------------------------------------------------------

  /** Runs `fn`; a ValidationError becomes the result, anything else is passed on. */
  const attempt = async <T>(
    fn: () => T | Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false; error: ValidationError }> => {
    try {
      return { ok: true, value: await fn() };
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      return { ok: false, error };
    }
  };

  const setupPage = (c: Context<WebEnv>, setup: TotpSetup, form: FormState, status?: 422) =>
    page(
      c,
      "account",
      "Set up two-factor sign-in",
      twoFactorSetupBody({ setup, csrfToken: csrf(c), form }),
      status,
    );

  app.post(
    "/account/2fa/setup",
    ...ui.mutate,
    guarded(async (c) => {
      const result = await attempt(() => twoFactor.beginSetup(ui.auth(c)));
      return result.ok
        ? setupPage(c, result.value, { values: {}, errors: {} })
        : ui.redirect(c, "/account", `Two-factor sign-in was not set up: ${result.error.message}.`);
    }),
  );

  app.post(
    "/account/2fa/confirm",
    ...ui.mutate,
    guarded(async (c) => {
      const signedIn = ui.auth(c);
      const values = await formValues(c);
      const result = await attempt(() =>
        twoFactor.confirmSetup(
          signedIn,
          text(values, "password"),
          text(values, "code"),
          c.get("clientIp"),
        ),
      );
      if (result.ok) {
        return page(c, "account", "Recovery codes", recoveryCodesBody({ codes: result.value }));
      }
      const setup = twoFactor.pendingSetup(signedIn.user);
      return setup === null
        ? ui.redirect(
            c,
            "/account",
            `Two-factor sign-in was not turned on: ${result.error.message}.`,
          )
        : setupPage(c, setup, failedForm(values, result.error), 422);
    }),
  );

  app.post(
    "/account/2fa/recovery-codes",
    ...ui.mutate,
    guarded(async (c) => {
      const values = await formValues(c);
      const result = await attempt(() =>
        twoFactor.regenerateRecoveryCodes(ui.auth(c), text(values, "password"), c.get("clientIp")),
      );
      return result.ok
        ? page(c, "account", "Recovery codes", recoveryCodesBody({ codes: result.value }))
        : ui.redirect(
            c,
            "/account",
            `No new recovery codes were created: ${result.error.message}.`,
          );
    }),
  );

  app.post(
    "/account/2fa/disable",
    ...ui.mutate,
    guarded(async (c) => {
      const values = await formValues(c);
      const result = await attempt(() =>
        twoFactor.disable(ui.auth(c), text(values, "password"), c.get("clientIp")),
      );
      return ui.redirect(
        c,
        "/account",
        result.ok
          ? "Two-factor sign-in was turned off."
          : `Two-factor sign-in is still on: ${result.error.message}.`,
      );
    }),
  );

  app.post(
    "/users/:id/2fa/reset",
    ...ui.mutate,
    guarded(async (c) => {
      const actor = ui.actor(c);
      const id = idParam(c);
      const result = await attempt(() => twoFactor.reset(actor, id));
      const user = users.get(actor, id);
      return ui.redirect(
        c,
        `/users/${user.id}`,
        result.ok
          ? `Two-factor sign-in of ${user.username} was turned off.`
          : `Nothing was reset: ${result.error.message}.`,
      );
    }),
  );

  // --- settings ------------------------------------------------------------------

  app.get(
    "/settings",
    ...ui.view,
    guarded((c) => {
      requireAdmin(ui.actor(c));
      return page(c, "settings", "Settings", settingsBody({ groups: settings }));
    }),
  );

  return app;
}
