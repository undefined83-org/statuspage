import type { Handle } from "@sveltejs/kit";
import { building } from "$app/environment";
import { database } from "$lib/server/db";
import { page_by_slug } from "$lib/server/contract";
import { public_route, public_status, public_error } from "$lib/server/public-status";
import { root_slug } from "$lib/server/root";
import { admin } from "$lib/server/admin";
import { oidc } from "$lib/server/oidc";
import { subscribe } from "$lib/server/subscribe";
import { integration } from "$lib/server/incident-api";
import { getRealtime, sse } from "$lib/server/realtime";
import { pageCache } from "$lib/server/page-cache";
import { staticRoute, versionAssets } from "$lib/server/static";
import { RateLimits, securityHeaders } from "$lib/server/security";
import { HttpError, apiError, retryable, text } from "$lib/server/http";
import { schema_pending } from "@status-page/core/migrate";
import { readers } from "$lib/server/config";
import { privateResponse, readerRoute, viewerGate } from "$lib/server/private-readers";
const limits = new RateLimits(database);
const render = (
  event: Parameters<Handle>[0]["event"],
  resolve: Parameters<Handle>[0]["resolve"],
) => resolve(event, { transformPageChunk: ({ html }) => versionAssets(html) });
// Public pages through the shared cache (status-page#44). The first use starts the page_events listener, whose
// every notification clears the cache.
let listening = false;
function cached(
  event: Parameters<Handle>[0]["event"],
  resolve: Parameters<Handle>[0]["resolve"],
) {
  if (readers.STATUS_PAGE_PRIVATE_VIEWERS) return render(event, resolve);
  if (!listening && pageCache.ttl > 0) {
    listening = true;
    const rt = getRealtime();
    rt.broadcaster.onAny(() => pageCache.clear());
    void rt.start().catch(() => {});
  }
  // event.url has lost the /__data.json suffix and the invalidation mask, so key on the request URL. HEAD shares the
  // GET entry: SvelteKit renders the full page for both and the response body of a HEAD is dropped later.
  const url = new URL(event.request.url);
  const key = `${url.pathname}${url.search}`;
  return pageCache.serve(key, async () => render(event, resolve), event.request.headers.get("accept-encoding"));
}
async function readiness() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const behind = await Promise.race([
      // Migrations run only in the deploy step; serve no traffic until it has.
      schema_pending(database(), BigInt(__STATUS_PAGE_LATEST_MIGRATION__)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("readiness deadline")), 2000);
      }),
    ]);
    return behind ? text("schema behind", 503) : text("ready");
  } catch {
    return text("not ready", 503);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
// The bare host is the configured public page; without one it stays an empty 404.
async function root(
  event: Parameters<Handle>[0]["event"],
  resolve: Parameters<Handle>[0]["resolve"],
) {
  const slug = root_slug();
  if (!slug || !(await page_by_slug(database(), slug))) return text("", 404);
  if (!["GET", "HEAD"].includes(event.request.method))
    return text("", 405, { allow: "GET,HEAD" });
  return cached(event, resolve);
}
// Old /<root-slug>/... links move permanently to the same path without the slug.
function legacy(method: string, url: URL) {
  const slug = root_slug();
  if (!slug || !["GET", "HEAD"].includes(method)) return null;
  const prefix = "/" + encodeURIComponent(slug);
  const path = url.pathname;
  if (path !== prefix && !path.startsWith(prefix + "/")) return null;
  if (path.endsWith("/__data.json")) return null;
  const rest = path.slice(prefix.length) || "/";
  // Refuse protocol-relative (//host) or backslash (/\host) redirect targets.
  if (rest.startsWith("//") || rest.startsWith("/\\")) return null;
  return text("", 301, {
    location: rest + url.search,
  });
}
export const handle: Handle = async ({ event, resolve }) => {
  if (building) return resolve(event);
  const path = event.url.pathname,
    integrationRoute =
      path === "/api/nextao/v1" || path.startsWith("/api/nextao/v1/");
  const publicRoute = public_route(path);
  const viewers = readerRoute(path, !!publicRoute) ? readers.STATUS_PAGE_PRIVATE_VIEWERS : undefined;
  let response: Response;
  try {
    // Trust is established from the socket, never adapter-node ADDRESS_HEADER.
    if (process.env.ADDRESS_HEADER) throw new HttpError(500);
    const wait =
      process.env.STATUS_PAGE_OUTER_HTTP_SECURITY === "1"
        ? 0
        : await limits.check(
            path,
            event.getClientAddress(),
            event.request.headers.get("x-forwarded-for"),
          );
    if (wait)
      throw new HttpError(
        429,
        `Too Many Requests! Wait for ${wait}s`,
        "rate_limited",
        { "retry-after": String(wait) },
      );
    if (viewers) {
      const document = !publicRoute && !path.startsWith("/sse/") &&
        !path.startsWith("/api/") && !event.isDataRequest &&
        (event.request.headers.get("accept") ?? "").includes("text/html");
      const denied = await viewerGate(database(), event.request, viewers, document);
      if (denied) return securityHeaders(privateResponse(denied));
    }
    const moved = legacy(event.request.method, event.url);
    if (path === "/healthz" || path === "/readyz") {
      response = ["GET", "HEAD"].includes(event.request.method)
        ? path === "/healthz"
          ? text("ok")
          : await readiness()
        : text("", 405, { allow: "GET,HEAD" });
    } else if (path === "/healthz/auth")
      // Dispatch before legacy slug redirects; this endpoint never resolves a session.
      response = await render(event, resolve);
    else if (path === "/data" || path.startsWith("/data/"))
      response = text("", 404);
    else if (publicRoute)
      response = moved
        ? text("", moved.status, {
            ...Object.fromEntries(moved.headers),
            "access-control-allow-origin": "*",
          })
        : await public_status(database(), event.request, publicRoute);
    else if (integrationRoute)
      response = await integration(database(), event.request);
    else if (path.startsWith("/auth/"))
      response = (await oidc(database(), event.request)) ?? text("", 404);
    else if (path === "/api/v1" || path.startsWith("/api/v1/"))
      response =
        (await subscribe(database(), event.request)) ??
        (await admin(database(), event.request)) ??
        text("", 404);
    else if (/^\/sse\/page\/[^/]+$/.test(path))
      response = ["GET", "HEAD"].includes(event.request.method)
        ? await sse(
            database(),
            decodeURIComponent(path.slice(10)),
            event.request,
          )
        : text("", 405, { allow: "GET,HEAD" });
    else if (
      path === "/admin" ||
      path.startsWith("/admin/") ||
      path.startsWith("/static/")
    )
      response =
        (await staticRoute(database(), event.request)) ?? text("", 404);
    else if (moved) response = moved;
    else if(path === "/subscribe") response = await render(event,resolve);
    else if (
      path === "/" ||
      path === "/__data.json" ||
      path === "/versions/classic" ||
      path === "/versions/classic/__data.json" ||
      path === "/uptime" ||
      path === "/uptime/__data.json" ||
      path === "/history" ||
      path === "/history/__data.json"
    )
      response = await root(event, resolve);
    else if (
      /^\/[^/]+(?:\/__data.json)?$/.test(path) &&
      !path.startsWith("/_pub")
    ) {
      const slug = decodeURIComponent(path.split("/")[1]);
      if (!(await page_by_slug(database(), slug)))
        response = text("page not found", 404);
      else if (!["GET", "HEAD"].includes(event.request.method))
        response = text("", 405, { allow: "GET,HEAD" });
      else response = await cached(event, resolve);
    } else if (path.endsWith("/")) response = text("", 404);
    else if (event.route.id || path.startsWith("/_pub/"))
      response = await render(event, resolve);
    else response = text("", 404);
  } catch (e) {
    response = publicRoute
      ? public_error(e)
      : integrationRoute
      ? apiError(e)
      : e instanceof HttpError
        ? text(e.message, e.status, e.headers)
        : retryable(e)
          ? text("conflict with a concurrent change; retry", 503, { "retry-after": "1" })
          : text("", 500);
  }
  if (
    (path === "/api/v1" || path.startsWith("/api/v1/")) &&
    !response.headers.has("cache-control")
  ) {
    // Admin API answers depend on the caller's session and page roles,
    // errors included: no shared or browser cache may keep or replay them.
    response = new Response(response.body, response);
    response.headers.set("cache-control", "private, no-store");
  }
  if (event.request.method === "HEAD") {
    await response.body?.cancel();
    response = new Response(null, {
      status: response.status,
      headers: response.headers,
    });
  }
  return securityHeaders(viewers ? privateResponse(response) : response);
};
