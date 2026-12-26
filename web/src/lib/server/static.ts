import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { resolve, sep, extname } from "node:path";
import type { Queryable } from "./db";
import { sessionKey } from "./session";
import { resolve_session } from "./auth";
import { text } from "./http";
import { CSP } from "./security";
const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};
const publicRoot = () => process.env.PUBLIC_STATIC_DIR ?? "public/static";
const versions = new Map<string, Promise<string | null>>();
function contained(root: string, path: string): string | null {
  if (!path || path.includes("\0")) return null;
  const base = resolve(root),
    target = resolve(base, path);
  return target.startsWith(base + sep) ? target : null;
}
function decodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}
// Content hash of a public static file, fixed for the life of the process:
// the image's files never change underneath it.
export function assetVersion(name: string): Promise<string | null> {
  const target = contained(publicRoot(), name);
  if (!target) return Promise.resolve(null);
  let v = versions.get(target);
  if (!v) {
    const pending = stat(target)
      .then((s) => (s.isFile() ? readFile(target) : null))
      .then((b) =>
        b ? createHash("sha256").update(b).digest("hex").slice(0, 16) : null,
      )
      .catch(() => {
        // Missing or unreadable static assets are treated as unversioned misses and evicted.
        return null;
      })
      .then((hash) => {
        if (hash === null && versions.get(target) === pending)
          versions.delete(target);
        return hash;
      });
    v = pending;
    versions.set(target, v);
  }
  return v;
}
// The page links its stylesheet by content hash, so a browser can never pair
// new markup with a stylesheet it cached from an earlier release.
export async function versionAssets(html: string): Promise<string> {
  for(const name of ['status.css','subscriptions.css','uptime.css']) {
    const v=await assetVersion(name);
    if(v)html=html.replaceAll(`href="/static/${name}"`,`href="/static/${name}?v=${v}"`);
  }
  return html;
}
async function file(
  root: string,
  path: string,
  request?: Request,
  cacheControl?: string,
) {
  const target = contained(root, path);
  if (!target) return null;
  try {
    const s = await stat(target);
    if (!s.isFile()) return null;
    const headers: Record<string, string> = {
      "content-type": types[extname(target)] ?? "application/octet-stream",
      "last-modified": s.mtime.toUTCString(),
    };
    if (cacheControl) {
      headers["cache-control"] = cacheControl;
      headers.etag = `"${s.size.toString(16)}-${Math.floor(s.mtimeMs).toString(16)}"`;
      const match = request?.headers.get("if-none-match");
      if (match && match.split(/\s*,\s*/).includes(headers.etag))
        return new Response(null, { status: 304, headers });
    }
    return new Response(await readFile(target), { headers });
  } catch {
    return null;
  }
}
/**
 * The built admin document starts itself with an inline script. The policy names that
 * script by its hash, so it runs and any other inline script stays blocked.
 */
async function allowInlineScripts(response: Response): Promise<Response> {
  if (!response.headers.get("content-type")?.startsWith("text/html")) return response;
  const html = await response.text();
  const hashes = Array.from(
    html.matchAll(/<script>([\s\S]*?)<\/script>/g),
    ([, code]) => `'sha256-${createHash("sha256").update(code!).digest("base64")}'`,
  );
  const headers = new Headers(response.headers);
  headers.set(
    "content-security-policy",
    CSP.replace("script-src 'self'", ["script-src 'self'", ...hashes].join(" ")),
  );
  return new Response(html, { status: response.status, headers });
}
// A request carrying the current content hash may be kept forever; anything
// else (an unversioned link, or a hash from another release during a rollout)
// must be revalidated. Fonts are unversioned but change only with the design.
async function publicCacheControl(name: string, url: URL) {
  const v = url.searchParams.get("v");
  if (v && v === (await assetVersion(name)))
    return "public, max-age=31536000, immutable";
  if (extname(name) === ".woff2") return "public, max-age=86400";
  return "no-cache";
}
export async function staticRoute(
  pool: Queryable,
  request: Request,
): Promise<Response | null> {
  const url = new URL(request.url),
    path = url.pathname;
  if (path === "/admin" || path.startsWith("/admin/")) {
    const root = process.env.ADMIN_DIR ?? "admin";
    if (!sessionKey() || !(await file(root, "index.html"))) return null;
    let outcome;
    try {
      outcome = await resolve_session(pool, request);
    } catch {
      return text("", 500);
    }
    if (outcome.status === 403)
      return text(
        "<!doctype html><meta charset=utf-8><title>Not authorized</title><p>Your account is signed in but is not an administrator of this status page.",
        403,
        { "content-type": "text/html; charset=utf-8" },
      );
    if (!outcome.actor)
      return text("", 302, {
        location:
          "/auth/login?" +
          new URLSearchParams({ return_to: path + url.search }),
      });
    if (!["GET", "HEAD"].includes(request.method))
      return text("", 405, { allow: "GET,HEAD" });
    const decoded = decodeSegment(path.slice(7));
    if (decoded === null) return text("", 400);
    const found = (
      (await file(
        root,
        decoded || "index.html",
        request,
        // Their names carry a content hash. Private: only administrators may read them.
        decoded.startsWith("_app/immutable/") ? "private, max-age=31536000, immutable" : undefined,
      )) ??
      (await file(root, "index.html"))
    );
    return found && allowInlineScripts(found);
  }
  if (path.startsWith("/static/")) {
    if (!["GET", "HEAD"].includes(request.method))
      return text("", 405, { allow: "GET,HEAD" });
    const name = decodeSegment(path.slice(8));
    if (name === null || !contained(publicRoot(), name)) return text("", 404);
    return (
      (await file(
        publicRoot(),
        name,
        request,
        await publicCacheControl(name, url),
      )) ?? text("", 404)
    );
  }
  return null;
}
