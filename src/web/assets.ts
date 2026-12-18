/**
 * Static files of the web UI: our stylesheet and script from `public/` and the
 * pinned htmx build from `node_modules`. They are served under URLs that
 * contain a content hash, so browsers may cache them forever.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { Hono } from "hono";

export interface Asset {
  /** e.g. `/assets/app.3f2a9c1b.css` */
  readonly url: string;
  /** Subresource integrity value, e.g. `sha384-…`. */
  readonly integrity: string;
  readonly contentType: string;
  readonly body: Buffer;
}

export interface Assets {
  readonly css: Asset;
  readonly js: Asset;
  readonly htmx: Asset;
}

const PUBLIC_DIR = new URL("../../public/", import.meta.url);

function asset(name: string, extension: string, contentType: string, body: Buffer): Asset {
  const hash = createHash("sha256").update(body).digest("hex").slice(0, 12);
  return {
    url: `/assets/${name}.${hash}.${extension}`,
    integrity: `sha384-${createHash("sha384").update(body).digest("base64")}`,
    contentType,
    body,
  };
}

export function loadAssets(publicDir: URL = PUBLIC_DIR): Assets {
  const htmxPath = createRequire(import.meta.url).resolve("htmx.org/dist/htmx.min.js");
  return {
    css: asset(
      "app",
      "css",
      "text/css; charset=utf-8",
      readFileSync(new URL("app.css", publicDir)),
    ),
    js: asset(
      "app",
      "js",
      "text/javascript; charset=utf-8",
      readFileSync(new URL("app.js", publicDir)),
    ),
    htmx: asset("htmx", "js", "text/javascript; charset=utf-8", readFileSync(htmxPath)),
  };
}

export function createAssetRoutes(assets: Assets): Hono {
  const app = new Hono();
  const byUrl = new Map(Object.values(assets).map((item: Asset) => [item.url, item]));
  app.get("/assets/:file", (c) => {
    const item = byUrl.get(c.req.path);
    if (item === undefined) {
      return c.notFound();
    }
    c.header("Content-Type", item.contentType);
    c.header("Cache-Control", "public, max-age=31536000, immutable");
    return c.body(new Uint8Array(item.body));
  });
  return app;
}
