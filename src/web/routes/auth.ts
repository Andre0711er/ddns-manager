/** Sign-in, sign-out and password change. */
import { type Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import {
  type AuthService,
  type LoginResult,
  SECOND_FACTOR_TTL_MS,
} from "../../application/auth-service.js";
import { ValidationError } from "../../application/errors.js";
import { clearSessionCookie, readSessionToken, setSessionCookie, type WebEnv } from "../session.js";
import { formValues, type Ui } from "../ui.js";
import { loginBody, passwordBody, secondFactorBody } from "../views/auth-pages.js";

/** Holds the challenge between password and code; only sent to /login. */
export const SECOND_FACTOR_COOKIE = "ddns_2fa";

export interface AuthRouteOptions {
  readonly auth: AuthService;
  readonly ui: Ui;
  /** True when the public URL is HTTPS: the cookie is then `Secure` and `__Host-`. */
  readonly secureCookies: boolean;
  readonly sessionMaxAgeMs: number;
}

export function createAuthRoutes({
  auth,
  ui,
  secureCookies,
  sessionMaxAgeMs,
}: AuthRouteOptions): Hono<WebEnv> {
  const app = new Hono<WebEnv>();

  app.get("/login", ...ui.open, (c) => {
    if (c.get("auth") !== null) {
      return c.redirect("/", 303);
    }
    return ui.render(c, { title: "Sign in", body: loginBody(), narrow: true });
  });

  app.post("/login", ...ui.openMutate, async (c) => {
    const values = await formValues(c);
    const login = values["login"] ?? "";
    const result = await auth.login({
      login,
      password: values["password"] ?? "",
      ip: c.get("clientIp"),
      userAgent: c.req.header("user-agent") ?? null,
    });
    if (!result.ok) {
      const form = { values: { login }, errors: {} };
      if (result.reason === "second_factor") {
        setCookie(c, SECOND_FACTOR_COOKIE, result.challenge, {
          path: "/login",
          httpOnly: true,
          secure: secureCookies,
          sameSite: "Strict",
          maxAge: SECOND_FACTOR_TTL_MS / 1000,
        });
        return c.redirect("/login/2fa", 303);
      }
      if (result.reason === "rate_limited") {
        c.header("Retry-After", String(Math.ceil(result.retryAfterMs / 1000)));
        return ui.render(c, {
          title: "Sign in",
          narrow: true,
          status: 429,
          body: loginBody({ ...form, formError: "Too many attempts. Please try again later." }),
        });
      }
      return ui.render(c, {
        title: "Sign in",
        narrow: true,
        status: 401,
        body: loginBody({ ...form, formError: "Invalid username or password." }),
      });
    }
    return signedIn(c, result);
  });

  /** Starts the session of a completed sign-in. */
  const signedIn = (c: Context<WebEnv>, result: Extract<LoginResult, { ok: true }>) => {
    // A session from before the login never survives it (session fixation).
    const previous = c.get("auth");
    if (previous !== null) {
      auth.logout(readSessionToken(c, secureCookies), ui.actor(c));
    }
    setSessionCookie(c, result.token, secureCookies, sessionMaxAgeMs);
    return c.redirect(result.user.mustChangePassword ? "/account/password" : "/", 303);
  };

  app.get("/login/2fa", ...ui.open, (c) => {
    if (getCookie(c, SECOND_FACTOR_COOKIE) === undefined) {
      return c.redirect("/login", 303);
    }
    return ui.render(c, { title: "Two-factor sign-in", body: secondFactorBody(), narrow: true });
  });

  app.post("/login/2fa", ...ui.openMutate, async (c) => {
    const values = await formValues(c);
    const result = await auth.completeSecondFactor({
      challenge: getCookie(c, SECOND_FACTOR_COOKIE),
      code: values["code"] ?? "",
      ip: c.get("clientIp"),
      userAgent: c.req.header("user-agent") ?? null,
    });
    if (result.ok) {
      deleteCookie(c, SECOND_FACTOR_COOKIE, { path: "/login", secure: secureCookies });
      return signedIn(c, result);
    }
    if (result.reason === "invalid_code" || result.reason === "rate_limited") {
      if (result.reason === "rate_limited") {
        c.header("Retry-After", String(Math.ceil(result.retryAfterMs / 1000)));
      }
      return ui.render(c, {
        title: "Two-factor sign-in",
        narrow: true,
        status: result.reason === "rate_limited" ? 429 : 401,
        body: secondFactorBody({
          values: {},
          errors: {},
          formError:
            result.reason === "rate_limited"
              ? "Too many attempts. Please try again later."
              : "Invalid code.",
        }),
      });
    }
    deleteCookie(c, SECOND_FACTOR_COOKIE, { path: "/login", secure: secureCookies });
    return ui.render(c, {
      title: "Sign in",
      narrow: true,
      status: 401,
      body: loginBody({
        values: {},
        errors: {},
        formError: "The sign-in expired or had too many wrong codes. Please sign in again.",
      }),
    });
  });

  app.post("/logout", ...ui.mutate, (c) => {
    auth.logout(readSessionToken(c, secureCookies), ui.actor(c));
    clearSessionCookie(c, secureCookies);
    return c.redirect("/login", 303);
  });

  app.get("/account/password", ...ui.view, (c) => {
    const { session, user } = ui.auth(c);
    return ui.render(c, {
      title: "Change password",
      active: "account",
      narrow: true,
      body: passwordBody({ csrfToken: session.csrfToken, forced: user.mustChangePassword }),
    });
  });

  app.post("/account/password", ...ui.mutate, async (c) => {
    const signedIn = ui.auth(c);
    const values = await formValues(c);
    try {
      const { current = "", password = "" } = values;
      await auth.changePassword(signedIn, current, password, c.get("clientIp"));
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      return ui.render(c, {
        title: "Change password",
        active: "account",
        narrow: true,
        status: 422,
        body: passwordBody({
          csrfToken: signedIn.session.csrfToken,
          forced: signedIn.user.mustChangePassword,
          form: { values: {}, errors: {}, formError: error.message },
        }),
      });
    }
    return ui.redirect(c, "/", "Your password was changed.");
  });

  return app;
}
