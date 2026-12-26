import { HttpError, json } from "./http";

const endpoints = new Set([
  "summary.json", "status.json", "components.json", "incidents.json",
  "incidents/unresolved.json", "scheduled-maintenances.json",
  "scheduled-maintenances/upcoming.json", "scheduled-maintenances/active.json",
  "badge.svg",
]);
export type PublicRoute = { slug: string | null; endpoint: string };
export function public_route(path: string): PublicRoute | null {
  const api = /^(?:\/([^/]+))?\/api\/v2(?:\/(.*))?$/.exec(path);
  const feed = /^(?:\/([^/]+))?\/(history\.(?:rss|atom))$/.exec(path);
  const badge = /^(?:\/([^/]+))?\/(badge\.svg)$/.exec(path);
  const match = api ?? feed ?? badge;
  if (!match) return null;
  let slug = null;
  if (match[1]) {
    try { slug = decodeURIComponent(match[1]); }
    catch { slug = ""; }
  }
  return { slug, endpoint: match[2] ?? "" };
}
export const public_headers = (endpoint: string, ok: boolean) => ({
  "access-control-allow-origin": "*",
  "cache-control": ok ? "public, max-age=15" : "no-store",
  "content-type": endpoint === "history.rss"
    ? "application/rss+xml; charset=utf-8"
    : endpoint === "history.atom"
      ? "application/atom+xml; charset=utf-8"
      : endpoint === "badge.svg"
        ? "image/svg+xml; charset=utf-8"
        : "application/json; charset=utf-8",
});
export function public_error(error: unknown): Response {
  const e = error instanceof HttpError ? error : new HttpError(503, "Source unavailable");
  return json({ error: e.message }, e.status, {
    ...public_headers("", false), ...e.headers,
  });
}
export function public_method(route: PublicRoute, method: string): void {
  if (!endpoints.has(route.endpoint) && route.endpoint !== "history.rss" && route.endpoint !== "history.atom")
    throw new HttpError(404);
  if (!["GET", "HEAD"].includes(method))
    throw new HttpError(405, "", "method_not_allowed", { allow: "GET,HEAD" });
}
