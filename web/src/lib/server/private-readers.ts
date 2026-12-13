import type { Queryable } from "./db";
import { resolve_identity } from "./auth";

export function readerRoute(path: string, publicData: boolean) {
  if (publicData || path.startsWith("/api/v1/subscribe")) return true;
  // Non-reader APIs and sign-in keep their own access policies.
  return !/^\/(?:auth\/|admin(?:\/|$)|static\/|_pub\/|healthz(?:\/auth)?$|readyz$|api\/(?:v1|nextao\/v1)(?:\/|$))/.test(path);
}

export async function viewerGate(
  db: Queryable, request: Request, subjects: readonly string[], document: boolean
): Promise<Response | null> {
  const identity = await resolve_identity(db, request);
  if (identity.actor && subjects.includes(identity.actor)) return null;
  if (identity.status === 401 && document && request.method === "GET") {
    const url = new URL(request.url);
    return new Response(null, {status:303,headers:{
      location: "/auth/login?return_to=" + encodeURIComponent(url.pathname + url.search)
    }});
  }
  return new Response(null, {status: identity.actor ? 403 : 401});
}

export function privateResponse(response: Response) {
  const result = new Response(response.body, response);
  result.headers.set("cache-control", "private, no-store");
  result.headers.set("x-robots-tag", "noindex, nofollow");
  result.headers.delete("access-control-allow-origin");
  result.headers.append("vary", "Cookie");
  return result;
}
