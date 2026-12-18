/** Building blocks for pages: form fields, badges, times, buttons. */
import { html, type SafeHtml } from "./html.js";

/** Values and messages of a submitted form, to show it again after a validation error. */
export interface FormState {
  readonly values: Readonly<Record<string, string>>;
  readonly errors: Readonly<Record<string, string>>;
  /** A message for the form as a whole. */
  readonly formError?: string | undefined;
}

export const emptyForm: FormState = { values: {}, errors: {} };

export interface FieldOptions {
  readonly name: string;
  readonly label: string;
  readonly form: FormState;
  readonly type?: "text" | "password" | "email" | "number" | "search";
  readonly hint?: string | undefined;
  readonly required?: boolean;
  readonly autocomplete?: string;
  readonly placeholder?: string;
  readonly min?: number;
  readonly max?: number;
}

const fieldId = (name: string) => `field-${name}`;

function describedBy(name: string, hint: string | undefined, error: string | undefined): string {
  return [
    hint === undefined ? "" : `${fieldId(name)}-hint`,
    error === undefined ? "" : `${fieldId(name)}-error`,
  ]
    .filter((id) => id !== "")
    .join(" ");
}

function messages(name: string, hint: string | undefined, error: string | undefined): SafeHtml {
  return html`${hint === undefined ? "" : html`<span class="hint" id="${fieldId(name)}-hint">${hint}</span>`}${
    error === undefined ? "" : html`<span class="error" id="${fieldId(name)}-error">${error}</span>`
  }`;
}

export function field(options: FieldOptions): SafeHtml {
  const { name, label, form, type = "text", hint } = options;
  const error = form.errors[name];
  const described = describedBy(name, hint, error);
  return html`<div class="field">
<label for="${fieldId(name)}">${label}</label>
<input id="${fieldId(name)}" name="${name}" type="${type}" value="${form.values[name] ?? ""}"${
    options.required === true ? html` required` : ""
  }${options.autocomplete === undefined ? "" : html` autocomplete="${options.autocomplete}"`}${
    options.placeholder === undefined ? "" : html` placeholder="${options.placeholder}"`
  }${options.min === undefined ? "" : html` min="${options.min}"`}${
    options.max === undefined ? "" : html` max="${options.max}"`
  }${error === undefined ? "" : html` aria-invalid="true"`}${
    described === "" ? "" : html` aria-describedby="${described}"`
  }>
${messages(name, hint, error)}
</div>`;
}

export function textarea(options: Omit<FieldOptions, "type">): SafeHtml {
  const { name, label, form, hint } = options;
  const error = form.errors[name];
  const described = describedBy(name, hint, error);
  return html`<div class="field">
<label for="${fieldId(name)}">${label}</label>
<textarea id="${fieldId(name)}" name="${name}" rows="3"${error === undefined ? "" : html` aria-invalid="true"`}${
    described === "" ? "" : html` aria-describedby="${described}"`
  }>${form.values[name] ?? ""}</textarea>
${messages(name, hint, error)}
</div>`;
}

export interface SelectOptions {
  readonly name: string;
  readonly label: string;
  readonly form: FormState;
  readonly options: readonly { readonly value: string; readonly label: string }[];
  readonly hint?: string | undefined;
}

export function select({ name, label, form, options, hint }: SelectOptions): SafeHtml {
  const error = form.errors[name];
  const described = describedBy(name, hint, error);
  const current = form.values[name] ?? "";
  return html`<div class="field">
<label for="${fieldId(name)}">${label}</label>
<select id="${fieldId(name)}" name="${name}"${error === undefined ? "" : html` aria-invalid="true"`}${
    described === "" ? "" : html` aria-describedby="${described}"`
  }>
${options.map(
  (option) =>
    html`<option value="${option.value}"${option.value === current ? html` selected` : ""}>${option.label}</option>`,
)}
</select>
${messages(name, hint, error)}
</div>`;
}

export function checkbox({
  name,
  label,
  form,
  hint,
}: {
  readonly name: string;
  readonly label: string;
  readonly form: FormState;
  readonly hint?: string | undefined;
}): SafeHtml {
  const checked = form.values[name] === "on";
  return html`<div class="field">
<label class="check"><input type="checkbox" name="${name}"${checked ? html` checked` : ""}> ${label}</label>
${messages(name, hint, form.errors[name])}
</div>`;
}

export function csrfInput(token: string): SafeHtml {
  return html`<input type="hidden" name="_csrf" value="${token}">`;
}

export function formError(form: FormState): SafeHtml {
  return form.formError === undefined
    ? html``
    : html`<div class="notice danger" role="alert">${form.formError}</div>`;
}

export type BadgeKind = "ok" | "warn" | "danger" | "neutral";

export function badge(text: string, kind: BadgeKind = "neutral"): SafeHtml {
  return html`<span class="badge${kind === "neutral" ? "" : ` ${kind}`}">${text}</span>`;
}

/** A timestamp as `2026-12-18 09:15 UTC` with the exact value in `datetime`. */
export function time(iso: string | null): SafeHtml {
  if (iso === null) {
    return html`<span class="muted">never</span>`;
  }
  return html`<time datetime="${iso}">${iso.slice(0, 16).replace("T", " ")} UTC</time>`;
}

/** A form with one button that POSTs to `action`; htmx asks for confirmation first. */
export function postButton({
  action,
  csrfToken,
  label,
  confirm,
  kind = "neutral",
  fields = {},
}: {
  readonly action: string;
  readonly csrfToken: string;
  readonly label: string;
  /** Asked before the post is sent (htmx; without JavaScript the post goes through directly). */
  readonly confirm: string;
  readonly kind?: "neutral" | "danger" | "primary";
  /** Further hidden fields sent with the post. */
  readonly fields?: Readonly<Record<string, string>>;
}): SafeHtml {
  return html`<form class="inline" method="post" action="${action}" hx-confirm="${confirm}">${csrfInput(csrfToken)}${Object.entries(
    fields,
  ).map(
    ([name, value]) => html`<input type="hidden" name="${name}" value="${value}">`,
  )}<button type="submit"${kind === "neutral" ? "" : html` class="${kind}"`}>${label}</button></form>`;
}

export function emptyState(text: string): SafeHtml {
  return html`<p class="muted">${text}</p>`;
}
