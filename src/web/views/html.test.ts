import { describe, expect, it } from "vitest";
import { loginPage, page, passwordPage } from "./auth-pages.js";
import { escapeHtml, html, SafeHtml } from "./html.js";

describe("html", () => {
  it("escapes interpolated values", () => {
    expect(html`<p title="${`"x" & 'y'`}">${"<script>"}</p>`.value).toBe(
      '<p title="&quot;x&quot; &amp; &#39;y&#39;">&lt;script&gt;</p>',
    );
  });

  it("keeps safe HTML, joins arrays and drops empty values", () => {
    const items = ["a", "<b>"].map((item) => html`<li>${item}</li>`);
    expect(html`<ul>${items}</ul>${null}${undefined}${false}${0}`.toString()).toBe(
      "<ul><li>a</li><li>&lt;b&gt;</li></ul>0",
    );
    expect(html`${new SafeHtml("<em>ok</em>")}`.value).toBe("<em>ok</em>");
  });

  it("escapes the five special characters", () => {
    expect(escapeHtml(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&#39;");
  });
});

describe("auth pages", () => {
  it("escape what the user typed", () => {
    const body = loginPage({ login: '"><script>alert(1)</script>', error: "<b>x</b>" });

    expect(body).not.toContain("<script>alert");
    expect(body).toContain("&quot;&gt;&lt;script&gt;");
    expect(body).toContain('<p role="alert">&lt;b&gt;x&lt;/b&gt;</p>');
  });

  it("carry the CSRF token in the password form", () => {
    expect(passwordPage({ csrfToken: "t<k>", forced: false })).toContain(
      '<input type="hidden" name="_csrf" value="t&lt;k&gt;">',
    );
    expect(page("A & B", html`<p>x</p>`)).toContain("<title>A &amp; B · ddns-manager</title>");
  });
});
