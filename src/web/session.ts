/** Session cookie handling, CSRF protection and login requirements for the web UI. */
import { timingSafeEqual } from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Authenticated, AuthService } from "../application/auth-service.js";
import type { Cidr, IpAddress } from "../domain/ip.js";
import { resolveClientIp, socketPeer } from "./client-ip.js";

export type WebEnv = {
  Variables: {
    auth: Authenticated | null;
    clientIp: IpAddress | null;
  };
};

/** `__Host-` binds the cookie to this exact origin, but needs HTTPS. */
export function sessionCookieName(secure: boolean): string {
  return secure ? "__Host-session" : "ddns_session";
}

export interface SessionOptions {
  readonly auth: AuthService;
  readonly trustedProxies: readonly Cidr[];
  /** True when the public URL is HTTPS: the cookie is then `Secure` and `__Host-`. */
  readonly secureCookies: boolean;
  /** Address of the TCP peer; defaults to the Node.js socket. */
  readonly getPeerAddress?: (c: Context) => string | undefined;
}

/** Resolves the client address and the signed-in user (if any) into `c.var`. */
export function sessionMiddleware(options: SessionOptions): MiddlewareHandler<WebEnv> {
  const getPeer = options.getPeerAddress ?? socketPeer;
  const cookie = sessionCookieName(options.secureCookies);
  return async (c, next) => {
    c.set(
      "clientIp",
      resolveClientIp({
        peer: getPeer(c),
        forwardedFor: c.req.header("x-forwarded-for"),
        trustedProxies: options.trustedProxies,
      }),
    );
    c.set("auth", options.auth.authenticate(getCookie(c, cookie)));
    await next();
  };
}

export function readSessionToken(c: Context, secure: boolean): string | undefined {
  return getCookie(c, sessionCookieName(secure));
}

export function setSessionCookie(
  c: Context,
  token: string,
  secure: boolean,
  maxAgeMs: number,
): void {
  setCookie(c, sessionCookieName(secure), token, {
    path: "/",
    httpOnly: true,
    secure,
    sameSite: "Lax",
    maxAge: Math.floor(maxAgeMs / 1000),
  });
}

export function clearSessionCookie(c: Context, secure: boolean): void {
  deleteCookie(c, sessionCookieName(secure), { path: "/", secure });
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const SAME_SITE_FETCHES = new Set(["same-origin", "none"]);

function equalTokens(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

async function submittedToken(c: Context): Promise<string | undefined> {
  const header = c.req.header("x-csrf-token");
  if (header !== undefined) {
    return header;
  }
  const type = c.req.header("content-type") ?? "";
  if (
    type.startsWith("application/x-www-form-urlencoded") ||
    type.startsWith("multipart/form-data")
  ) {
    const field = (await c.req.parseBody())["_csrf"];
    return typeof field === "string" ? field : undefined;
  }
  return undefined;
}

/**
 * Rejects cross-site state changes: the request must come from our own origin
 * (`Sec-Fetch-Site` or `Origin`, at least one of them must be present) and,
 * once signed in, carry the session's CSRF token (header `X-CSRF-Token` or
 * form field `_csrf`).
 */
export function csrfProtection(expectedOrigin: string): MiddlewareHandler<WebEnv> {
  return async (c, next) => {
    if (SAFE_METHODS.has(c.req.method)) {
      return next();
    }
    const fetchSite = c.req.header("sec-fetch-site");
    const origin = c.req.header("origin");
    const sameOrigin =
      (fetchSite === undefined || SAME_SITE_FETCHES.has(fetchSite)) &&
      (origin === undefined || origin === expectedOrigin) &&
      (fetchSite !== undefined || origin !== undefined);
    const auth = c.get("auth");
    const tokenOk =
      auth === null ||
      (await submittedToken(c).then(
        (token) => token !== undefined && equalTokens(token, auth.session.csrfToken),
      ));
    if (!sameOrigin || !tokenOk) {
      return c.text("Forbidden: the request did not come from this site.", 403);
    }
    return next();
  };
}

/** Paths a user who must change their password may still use. */
const PASSWORD_CHANGE_PATHS = new Set(["/account/password", "/logout"]);

/** Sends visitors to the login page, and users with a forced password change to that form. */
export function requireLogin(): MiddlewareHandler<WebEnv> {
  return async (c, next) => {
    const auth = c.get("auth");
    if (auth === null) {
      return c.redirect("/login", 303);
    }
    if (auth.user.mustChangePassword && !PASSWORD_CHANGE_PATHS.has(c.req.path)) {
      return c.redirect("/account/password", 303);
    }
    return next();
  };
}
