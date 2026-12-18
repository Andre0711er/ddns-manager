/** Sign-in, sign-out and password change. */
import { Hono } from "hono";
import type { AuthService } from "../../application/auth-service.js";
import { ValidationError } from "../../application/errors.js";
import { clearSessionCookie, readSessionToken, setSessionCookie, type WebEnv } from "../session.js";
import { formValues, type Ui } from "../ui.js";
import { loginBody, passwordBody } from "../views/auth-pages.js";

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
    // A session from before the login never survives it (session fixation).
    const previous = c.get("auth");
    if (previous !== null) {
      auth.logout(readSessionToken(c, secureCookies), ui.actor(c));
    }
    setSessionCookie(c, result.token, secureCookies, sessionMaxAgeMs);
    return c.redirect(result.user.mustChangePassword ? "/account/password" : "/", 303);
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
