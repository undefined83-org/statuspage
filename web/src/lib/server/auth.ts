import { parseCookie } from "cookie-v2";
import { get as get_identity } from "@status-page/core/admin_identity";
import type { Queryable } from "./db";
import { verify as verifyToken } from "./adapters/api-token";
import { sessionKey, from_cookie_header, inspect_session, COOKIE_NAME, equal } from "./session";
import { countSession } from "./auth-counters";
import { HttpError } from "./http";
import { require_same_origin } from "./csrf";
/** Who is calling: a global admin, or a user whose pages come from admin_page_roles. */
export type Principal = { actor: string; admin: boolean };

export async function resolve_identity(
  pool: Queryable,
  request: Request,
): Promise<{ status: number; actor?: string; admin?: boolean }> {
  const key = sessionKey(),
    raw = from_cookie_header(request.headers.get("cookie"));
  if (!raw) {
    // readCookie also rejects duplicate/empty cookies; those are invalid, not absent.
    const present = Object.hasOwn(parseCookie(request.headers.get("cookie") ?? ""), COOKIE_NAME);
    countSession(request, present ? "session.invalid" : "session.missing");
    return { status: 401 };
  }
  const { claims, outcome } = key
    ? inspect_session(raw, key)
    : { claims: null, outcome: "session.invalid" as const };
  if (!claims) {
    countSession(request, outcome);
    return { status: 401 };
  }
  const user = await get_identity(pool, claims.sub);
  if (!user) {
    countSession(request, "session.invalid");
    return { status: 401 };
  }
  if (user.session_epoch !== claims.epoch) {
    countSession(request, "session.revoked");
    return { status: 401 };
  }
  countSession(request, "session.valid");
  return { status: 200, actor: user.user_id, admin: user.is_admin };
}
export async function resolve_session(pool: Queryable, request: Request) {
  const identity = await resolve_identity(pool, request);
  if (!identity.actor || identity.admin) return identity;
  const user = { user_id: identity.actor };
  // A user who is not a global admin gets in with a role on at least one page.
  const roles = await pool.query("SELECT 1 FROM admin_page_roles WHERE user_id=$1 LIMIT 1", [user.user_id]);
  return roles.rowCount ? { status: 200, actor: user.user_id, admin: false } : { status: 403 };
}
/** The caller of an admin route; per-page checks for non-admins are in page-roles.ts. */
export async function require_principal(
  pool: Queryable,
  request: Request,
): Promise<Principal> {
  const token = request.headers
    .get("authorization")
    ?.match(/^Bearer (.+)$/)?.[1];
  if (token) {
    const expected = process.env.STATUS_PAGE_ADMIN_TOKEN;
    if (expected && equal(expected, token)) return { actor: "token:service", admin: true };
    if (token.startsWith("spat_p_")) {
      try {
        const v = await verifyToken(pool, token);
        if (v?.scope === "admin" && v.page_id === null)
          return { actor: `token:${v.ident}`, admin: true };
      } catch {
        /* independent session status wins */
      }
    }
  }
  let result: { status: number; actor?: string; admin?: boolean };
  try {
    result = await resolve_session(pool, request);
  } catch {
    result = { status: 500 };
  }
  if (result.actor) {
    require_same_origin(request);
    return { actor: result.actor, admin: result.admin === true };
  }
  throw new HttpError(result.status);
}
