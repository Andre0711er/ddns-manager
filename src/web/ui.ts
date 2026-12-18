/**
 * Shared parts of all web UI routes: middleware chains, the page layout,
 * flash messages and the mapping of service errors to pages.
 */
import type { Context, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { UserActor } from "../application/actor.js";
import { type Authenticated, actorOf } from "../application/auth-service.js";
import { ForbiddenError, NotFoundError } from "../application/errors.js";
import type { User } from "../domain/entities.js";
import type { Assets } from "./assets.js";
import {
  csrfProtection,
  requireLogin,
  type SessionOptions,
  sessionMiddleware,
  type WebEnv,
} from "./session.js";
import { html, type SafeHtml } from "./views/html.js";

/** Largest accepted form body. */
export const MAX_FORM_BYTES = 16 * 1024;
const FLASH_COOKIE = "ddns_flash";

export type NavKey =
  | "dashboard"
  | "hosts"
  | "cnames"
  | "domains"
  | "updates"
  | "webhooks"
  | "users"
  | "audit"
  | "settings"
  | "account";

interface NavItem {
  readonly key: NavKey;
  readonly href: string;
  readonly label: string;
  readonly adminOnly?: boolean;
}

const NAV: readonly NavItem[] = [
  { key: "dashboard", href: "/", label: "Dashboard" },
  { key: "hosts", href: "/hosts", label: "Hosts" },
  { key: "cnames", href: "/cnames", label: "CNAMEs" },
  { key: "domains", href: "/domains", label: "Domains", adminOnly: true },
  { key: "updates", href: "/updates", label: "Update log" },
  { key: "webhooks", href: "/webhooks", label: "Webhooks", adminOnly: true },
  { key: "users", href: "/users", label: "Users", adminOnly: true },
  { key: "audit", href: "/audit", label: "Audit log", adminOnly: true },
  { key: "settings", href: "/settings", label: "Settings", adminOnly: true },
];

export interface PageOptions {
  readonly title: string;
  readonly body: SafeHtml;
  readonly active?: NavKey;
  readonly status?: 200 | 401 | 403 | 404 | 422 | 429;
  /** A narrow centered column, e.g. for the sign-in form. */
  readonly narrow?: boolean;
}

export interface UiOptions extends SessionOptions {
  readonly assets: Assets;
  /** Public origin, e.g. `https://dyndns.example.com`; requests must come from it. */
  readonly origin: string;
}

export type Ui = ReturnType<typeof createUi>;

export function createUi(options: UiOptions) {
  const session = sessionMiddleware(options);
  const csrf = csrfProtection(options.origin);
  const signedIn = requireLogin();
  const small = bodyLimit({
    maxSize: MAX_FORM_BYTES,
    onError: (c) => c.text("Payload Too Large", 413),
  });
  const { assets } = options;

  const layout = (
    page: PageOptions,
    user: User | null,
    csrfToken: string | null,
    flash: string | null,
  ) =>
    html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="htmx-config" content='{"includeIndicatorCSS":false,"defaultTimeout":30000}'>
<title>${page.title} · ddns-manager</title>
<link rel="stylesheet" href="${assets.css.url}" integrity="${assets.css.integrity}">
<script src="${assets.htmx.url}" integrity="${assets.htmx.integrity}" defer></script>
<script src="${assets.js.url}" integrity="${assets.js.integrity}" defer></script>
</head>
<body hx-boost:inherited="true"${
      user === null
        ? ""
        : html` hx-headers:inherited='${JSON.stringify({ "X-CSRF-Token": csrfToken })}'`
    }>
<a class="skip-link" href="#main">Skip to content</a>
<header class="topbar">
<a class="brand" href="/">ddns-manager</a>
${
  user === null
    ? ""
    : user.mustChangePassword
      ? html`<div class="account"><form class="inline" method="post" action="/logout" hx-boost="false"><input type="hidden" name="_csrf" value="${csrfToken}"><button type="submit" class="link">Sign out</button></form></div>`
      : html`<nav aria-label="Main"><ul class="nav">${NAV.filter(
          (item) => item.adminOnly !== true || user.role === "admin",
        ).map(
          (item) =>
            html`<li><a href="${item.href}"${item.key === page.active ? html` aria-current="page"` : ""}>${item.label}</a></li>`,
        )}</ul></nav>
<div class="account"><span class="hide-small">${user.username}</span>
<a href="/account"${page.active === "account" ? html` aria-current="page"` : ""}>Profile</a>
<form class="inline" method="post" action="/logout" hx-boost="false"><input type="hidden" name="_csrf" value="${csrfToken}"><button type="submit" class="link">Sign out</button></form></div>`
}
</header>
<main id="main"${page.narrow === true ? html` class="narrow"` : ""}>
<div id="toasts" role="status" aria-live="polite">${
      flash === null ? "" : html`<div class="notice ok">${flash}</div>`
    }</div>
${page.body}
</main>
</body>
</html>`;

  return {
    /** For pages that need a signed-in user. */
    view: [session, signedIn] as const,
    /** For form posts of signed-in users. */
    mutate: [small, session, csrf, signedIn] as const,
    /** For pages open to visitors (sign-in). */
    open: [session] as const,
    /** For form posts of visitors (sign-in). */
    openMutate: [small, session, csrf] as const,

    auth(c: Context<WebEnv>): Authenticated {
      return c.get("auth") as Authenticated;
    },

    actor(c: Context<WebEnv>): UserActor {
      return actorOf(c.get("auth") as Authenticated, c.get("clientIp"));
    },

    /** Renders a full page; htmx requests get the same page (boosted navigation swaps the body). */
    render(c: Context<WebEnv>, page: PageOptions): Response {
      const auth = c.get("auth");
      const flash = getCookie(c, FLASH_COOKIE) ?? null;
      if (flash !== null) {
        deleteCookie(c, FLASH_COOKIE, { path: "/" });
      }
      c.header("Cache-Control", "no-store");
      c.header("Vary", "HX-Request, Cookie");
      if (c.req.method !== "GET") {
        // A page rendered in answer to a post (a new secret, a form with errors)
        // has no URL of its own: keep the history entry of the page before.
        c.header("HX-Push-Url", "false");
      }
      return c.html(
        layout(page, auth?.user ?? null, auth?.session.csrfToken ?? "", flash).value,
        page.status ?? 200,
      );
    },

    /** Redirects after a successful post, with a message for the next page. */
    redirect(c: Context<WebEnv>, to: string, flash: string): Response {
      setCookie(c, FLASH_COOKIE, flash, {
        path: "/",
        httpOnly: true,
        sameSite: "Lax",
        maxAge: 60,
      });
      return c.redirect(to, 303);
    },

    /** Turns "not allowed" and "not found" into pages; other errors go on to the error handler. */
    errorPage(c: Context<WebEnv>, error: unknown): Response {
      if (error instanceof ForbiddenError) {
        return this.render(c, {
          title: "Not allowed",
          status: 403,
          body: html`<h1>Not allowed</h1><p>${error.message}.</p><p><a href="/">Back to the dashboard</a></p>`,
        });
      }
      if (error instanceof NotFoundError) {
        return this.render(c, {
          title: "Not found",
          status: 404,
          body: html`<h1>Not found</h1><p>${error.message}.</p><p><a href="/">Back to the dashboard</a></p>`,
        });
      }
      throw error;
    },
  };
}

/** Form fields of a request as strings (files and repeated fields are ignored). */
export async function formValues(c: Context): Promise<Record<string, string>> {
  const body = await c.req.parseBody();
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(body)) {
    if (typeof value === "string" && key !== "_csrf") {
      values[key] = value;
    }
  }
  return values;
}

/** Parses an integer form or query value; `undefined` for empty or invalid input. */
export function intValue(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value.trim())) {
    return undefined;
  }
  return Number(value.trim());
}

export type UiMiddleware = MiddlewareHandler<WebEnv>;
