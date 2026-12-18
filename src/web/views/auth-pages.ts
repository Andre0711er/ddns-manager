/** Sign-in, password change and the start of the session. */
import { MIN_PASSWORD_LENGTH } from "../../domain/users.js";
import { csrfInput, emptyForm, type FormState, field, formError } from "./components.js";
import { html, type SafeHtml } from "./html.js";

export function loginBody(form: FormState = emptyForm): SafeHtml {
  return html`<div class="card">
<h1>Sign in</h1>
${formError(form)}
<form class="stack" method="post" action="/login" hx-boost="false">
${field({ name: "login", label: "Username or email", form, required: true, autocomplete: "username" })}
${field({ name: "password", label: "Password", form: { ...form, values: {} }, type: "password", required: true, autocomplete: "current-password" })}
<div class="actions"><button type="submit" class="primary">Sign in</button></div>
</form>
</div>`;
}

/** The second step of a sign-in with two-factor sign-in. */
export function secondFactorBody(form: FormState = emptyForm): SafeHtml {
  return html`<div class="card">
<h1>Two-factor sign-in</h1>
${formError(form)}
<form class="stack" method="post" action="/login/2fa" hx-boost="false">
${field({
  name: "code",
  label: "Code",
  form: { ...form, values: {} },
  required: true,
  autocomplete: "one-time-code",
  hint: "The 6-digit code from your authenticator app, or one of your recovery codes.",
})}
<div class="actions"><button type="submit" class="primary">Sign in</button> <a href="/login">Start over</a></div>
</form>
</div>`;
}

export function passwordBody({
  csrfToken,
  forced,
  form = emptyForm,
}: {
  readonly csrfToken: string;
  readonly forced: boolean;
  readonly form?: FormState;
}): SafeHtml {
  const blank = { ...form, values: {} };
  return html`<div class="card">
<h1>Change password</h1>
${forced ? html`<p class="notice warn">Please choose your own password before you continue.</p>` : ""}
${formError(form)}
<form class="stack" method="post" action="/account/password">
${csrfInput(csrfToken)}
${field({ name: "current", label: "Current password", form: blank, type: "password", required: true, autocomplete: "current-password" })}
${field({
  name: "password",
  label: "New password",
  form: blank,
  type: "password",
  required: true,
  autocomplete: "new-password",
  hint: `At least ${MIN_PASSWORD_LENGTH} characters. A few random words make a good password.`,
})}
<div class="actions"><button type="submit" class="primary">Change password</button></div>
</form>
</div>`;
}
