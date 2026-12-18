/** Sign-in pages. Plain, unstyled HTML; the design system follows with the admin UI (M7). */
import type { User } from "../../domain/entities.js";
import { MIN_PASSWORD_LENGTH } from "../../domain/users.js";
import { html, type SafeHtml } from "./html.js";

export function page(title: string, body: SafeHtml): string {
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · ddns-manager</title>
</head>
<body>
<main>
<h1>${title}</h1>
${body}
</main>
</body>
</html>`.value;
}

const errorBox = (error: string | undefined) =>
  error === undefined ? "" : html`<p role="alert">${error}</p>`;

export function loginPage({ error, login = "" }: { error?: string; login?: string } = {}): string {
  return page(
    "Sign in",
    html`${errorBox(error)}
<form method="post" action="/login">
<p><label>Username or email<br><input name="login" autocomplete="username" required autofocus value="${login}"></label></p>
<p><label>Password<br><input name="password" type="password" autocomplete="current-password" required></label></p>
<p><button type="submit">Sign in</button></p>
</form>`,
  );
}

export function passwordPage({
  csrfToken,
  forced,
  error,
}: {
  csrfToken: string;
  forced: boolean;
  error?: string;
}): string {
  return page(
    "Change password",
    html`${forced ? html`<p>Please choose your own password before you continue.</p>` : ""}
${errorBox(error)}
<form method="post" action="/account/password">
<input type="hidden" name="_csrf" value="${csrfToken}">
<p><label>Current password<br><input name="current" type="password" autocomplete="current-password" required></label></p>
<p><label>New password (at least ${MIN_PASSWORD_LENGTH} characters)<br><input name="password" type="password" autocomplete="new-password" minlength="${MIN_PASSWORD_LENGTH}" required></label></p>
<p><button type="submit">Change password</button></p>
</form>`,
  );
}

export function homePage({ user, csrfToken }: { user: User; csrfToken: string }): string {
  return page(
    "ddns-manager",
    html`<p>Signed in as <strong>${user.username}</strong> (${user.role}).</p>
<p>The admin interface follows in the next milestone.</p>
<p><a href="/account/password">Change password</a></p>
<form method="post" action="/logout">
<input type="hidden" name="_csrf" value="${csrfToken}">
<button type="submit">Sign out</button>
</form>`,
  );
}
