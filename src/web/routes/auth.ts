/** Sign-in, sign-out, password change and the start page of the web UI. */
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { type Authenticated, type AuthService, actorOf } from "../../application/auth-service.js";
import { ValidationError } from "../../application/errors.js";
import {
  clearSessionCookie,
  csrfProtection,
  readSessionToken,
  requireLogin,
  type SessionOptions,
  sessionMiddleware,
  setSessionCookie,
  type WebEnv,
} from "../session.js";
import { homePage, loginPage, passwordPage } from "../views/auth-pages.js";

export interface AuthRouteOptions extends SessionOptions {
  readonly auth: AuthService;
  /** Public origin, e.g. `https://dyndns.example.com`; requests must come from it. */
  readonly origin: string;
  readonly sessionMaxAgeMs: number;
}

/** Largest accepted form body. */
export const MAX_FORM_BYTES = 16 * 1024;

/** The signed-in user; only for handlers behind `requireLogin`. */
const signedInUser = (c: Context<WebEnv>): Authenticated => c.get("auth") as Authenticated;

const field = (body: Record<string, unknown>, name: string): string => {
  const value = body[name];
  return typeof value === "string" ? value : "";
};

export function createAuthRoutes(options: AuthRouteOptions): Hono<WebEnv> {
  const app = new Hono<WebEnv>();
  const session = sessionMiddleware(options);
  const csrf = csrfProtection(options.origin);
  const signedIn = requireLogin();
  const secure = options.secureCookies;
  // Form posts are small; anything larger is refused before it is read into memory.
  const small = bodyLimit({
    maxSize: MAX_FORM_BYTES,
    onError: (c) => c.text("Payload Too Large", 413),
  });
  const noStore = (c: { header: (name: string, value: string) => void }) =>
    c.header("Cache-Control", "no-store");

  app.get("/login", session, (c) => {
    if (c.get("auth") !== null) {
      return c.redirect("/", 303);
    }
    noStore(c);
    return c.html(loginPage());
  });

  app.post("/login", small, session, csrf, async (c) => {
    noStore(c);
    const body = await c.req.parseBody();
    const login = field(body, "login");
    const result = await options.auth.login({
      login,
      password: field(body, "password"),
      ip: c.get("clientIp"),
      userAgent: c.req.header("user-agent") ?? null,
    });
    if (!result.ok) {
      if (result.reason === "rate_limited") {
        c.header("Retry-After", String(Math.ceil(result.retryAfterMs / 1000)));
        return c.html(
          loginPage({ error: "Too many attempts. Please try again later.", login }),
          429,
        );
      }
      return c.html(loginPage({ error: "Invalid username or password.", login }), 401);
    }
    // A session from before the login never survives it (session fixation).
    const previous = c.get("auth");
    if (previous !== null) {
      options.auth.logout(readSessionToken(c, secure), actorOf(previous, c.get("clientIp")));
    }
    setSessionCookie(c, result.token, secure, options.sessionMaxAgeMs);
    return c.redirect(result.user.mustChangePassword ? "/account/password" : "/", 303);
  });

  app.post("/logout", small, session, csrf, signedIn, (c) => {
    options.auth.logout(readSessionToken(c, secure), actorOf(signedInUser(c), c.get("clientIp")));
    clearSessionCookie(c, secure);
    return c.redirect("/login", 303);
  });

  app.get("/account/password", session, signedIn, (c) => {
    noStore(c);
    const auth = signedInUser(c);
    return c.html(
      passwordPage({ csrfToken: auth.session.csrfToken, forced: auth.user.mustChangePassword }),
    );
  });

  app.post("/account/password", small, session, csrf, signedIn, async (c) => {
    noStore(c);
    const auth = signedInUser(c);
    const body = await c.req.parseBody();
    try {
      await options.auth.changePassword(
        auth,
        field(body, "current"),
        field(body, "password"),
        c.get("clientIp"),
      );
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      return c.html(
        passwordPage({
          csrfToken: auth.session.csrfToken,
          forced: auth.user.mustChangePassword,
          error: error.message,
        }),
        422,
      );
    }
    return c.redirect("/", 303);
  });

  app.get("/", session, signedIn, (c) => {
    noStore(c);
    const auth = signedInUser(c);
    return c.html(homePage({ user: auth.user, csrfToken: auth.session.csrfToken }));
  });

  return app;
}
