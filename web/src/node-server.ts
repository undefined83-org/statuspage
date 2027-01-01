// The adapter's asset middleware runs before SvelteKit hooks. The outer Node
// listener therefore applies headers and IP buckets to assets as well as routes.
import { createServer } from "node:http";
import { readers } from "./lib/server/config";
import { CSP, RateLimits } from "./lib/server/security";
import { closeDatabase, rateLimitDatabase } from "./lib/server/db";
import { apiError, HttpError } from "./lib/server/http";
import { mediaTypeOf } from "./lib/server/media-type";
import { public_route, public_method, public_error } from "./lib/server/public-http";
process.env.STATUS_PAGE_OUTER_HTTP_SECURITY = "1";
process.env.BODY_SIZE_LIMIT ??= "2097152";
if (process.env.ADDRESS_HEADER)
  throw new Error(
    "ADDRESS_HEADER bypasses trusted-proxy rules; use STATUS_PAGE_TRUSTED_PROXIES",
  );
const privateViewers = Boolean(readers.STATUS_PAGE_PRIVATE_VIEWERS);
const modulePath = "./handler.js";
const { handler } = await import(/* @vite-ignore */ modulePath);
// The handler bundle keeps its own pool; this bundle's copy of db.ts only opens
// the small rate-limit pool.
const limits = new RateLimits(rateLimitDatabase);
const server = createServer(async (req, res) => {
  const headers: Record<string, string> = {
    "content-security-policy": CSP,
    "strict-transport-security": "max-age=31536000; includeSubDomains",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "strict-origin-when-cross-origin",
    "permissions-policy": "geolocation=(), microphone=(), camera=()",
  };
  for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
  // adapter-node writes the status before awaiting the first body chunk. Flush
  // SSE headers immediately rather than delaying EventSource open for 15s.
  const writeHead = res.writeHead;
  res.writeHead = (...args: any[]) => {
    const result = Reflect.apply(writeHead, res, args);
    if (mediaTypeOf(res.getHeader("content-type")) === "text/event-stream")
      res.flushHeaders();
    return result;
  };
  try {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    const publicRoute = public_route(path);
    if (publicRoute && !privateViewers) res.setHeader("access-control-allow-origin", "*");
    const xff = req.headers["x-forwarded-for"];
    const wait = await limits.check(
      path,
      req.socket.remoteAddress ?? "",
      Array.isArray(xff) ? xff.join(",") : (xff ?? null),
    );
    if (wait) {
      res.setHeader("retry-after", String(wait));
      res.statusCode = 429;
      if (publicRoute) {
        const error = public_error(new HttpError(429, "Rate limited", "rate_limited"));
        for (const [key, value] of error.headers) {
          if (privateViewers && key === "access-control-allow-origin") continue;
          res.setHeader(key, value);
        }
        if (privateViewers) {
          res.setHeader("cache-control", "private, no-store");
          res.setHeader("x-robots-tag", "noindex, nofollow");
        }
        res.end(req.method === "HEAD" ? undefined : await error.text());
      } else if (path === "/api/nextao/v1" || path.startsWith("/api/nextao/v1/")) {
        const error = apiError(
          new HttpError(429, "Rate limited", "rate_limited", {
            "retry-after": String(wait),
          }),
        );
        for (const [key, value] of error.headers) res.setHeader(key, value);
        res.end(req.method === "HEAD" ? undefined : await error.text());
      } else {
        res.setHeader("content-type", "text/plain; charset=utf-8");
        res.end(
          req.method === "HEAD"
            ? undefined
            : `Too Many Requests! Wait for ${wait}s`,
        );
      }
      return;
    }
    // Reject public writes before SvelteKit's form CSRF gate, which otherwise
    // turns a cross-origin form POST into 403 instead of this API's 405.
    if (publicRoute && !privateViewers) {
      try { public_method(publicRoute, req.method ?? "GET"); }
      catch (e) {
        const error = public_error(e);
        res.statusCode = error.status;
        for (const [key, value] of error.headers) res.setHeader(key, value);
        res.end(req.method === "HEAD" ? undefined : await error.text());
        return;
      }
    }
    handler(req, res);
  } catch {
    if (!res.headersSent) {
      res.statusCode = 500;
      res.end();
    } else res.destroy();
  }
});
// Above the gateway's 60 s idle pool: a shorter timeout closes sockets Envoy is reusing (503s).
server.keepAliveTimeout = 120_000;
const port = Number(
  process.env.PORT ?? process.env.BIND_ADDR?.split(":").at(-1) ?? 3000,
);
const host = process.env.HOST ?? "0.0.0.0";
server.listen(port, host, () =>
  console.log(
    `status-page HTTP listening on ${host}:${(server.address() as { port: number }).port}`,
  ),
);
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.once(signal, () => {
    server.close(() => {
      void closeDatabase().finally(() => process.exit(0));
    });
    setTimeout(() => {
      server.closeAllConnections();
      process.exit(0);
    }, 30000).unref();
  });
