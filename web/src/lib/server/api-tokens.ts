// status-page#32: API key management over the admin REST API, matching
// Statuspage's API key page. Until now only `status-admin token` could mint,
// list and revoke keys. The api_tokens table audits itself (created_by,
// revoked_by), so these routes write no audit_log row: an all-pages key has no
// page to attribute (migration 0005). The secret is returned once, on create.
import * as tokens from "@status-page/core/api_token";
import type { Queryable } from "./db";
import { parse_when } from "@status-page/core/when";
import { HttpError, body, json, text, uuid, one } from "./http";

const NO_STORE = { "cache-control": "private, no-store" };
const NAME_MAX = 200;
const IDENT = /^[0-9a-f]{16}$/;

type Row = tokens.TokenRow;

/** The public view of a key: never its hash. */
function view(r: Row) {
  return {
    ident: r.ident,
    name: r.name,
    scope: r.scope,
    page_id: r.page_id,
    reporter: r.reporter === null ? null : { agent_id: r.reporter.agentId, name: r.reporter.name },
    created_by: r.created_by,
    created_at: new Date(r.created_at).toISOString(),
    expires_at: r.expires_at === null ? null : new Date(r.expires_at).toISOString(),
    revoked_at: r.revoked_at === null ? null : new Date(r.revoked_at).toISOString(),
    revoked_by: r.revoked_by,
    last_used_at: r.last_used_at === null ? null : new Date(r.last_used_at).toISOString(),
  };
}

function text_field(value: unknown, name: string, max: number): string {
  if (typeof value !== "string") throw new HttpError(422, `${name} must be a string`);
  const v = value.trim();
  if (!v || Array.from(v).length > max || v.includes("\0") || !v.isWellFormed())
    throw new HttpError(400, `${name} must contain 1–${max} characters after trimming and no NUL`);
  return v;
}

function expiry(value: unknown): Date | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new HttpError(422, "expires_at must be a string");
  // The CLI's parser maps :60 to :59.999; the API refuses a leap second instead.
  if (/T\d{2}:\d{2}:60/i.test(value)) throw new HttpError(400, "expires_at must be an RFC 3339 timestamp or YYYY-MM-DD");
  let at: Date;
  try {
    at = parse_when(value); // the CLI's parser: RFC 3339 with an offset, or YYYY-MM-DD (UTC midnight)
  } catch {
    throw new HttpError(400, "expires_at must be an RFC 3339 timestamp or YYYY-MM-DD");
  }
  if (+at <= Date.now()) throw new HttpError(400, "expires_at must be in the future");
  // A four-digit UTC year keeps the stored value inside RFC 3339 when it is read back.
  if (at.getUTCFullYear() > 9999) throw new HttpError(400, "expires_at must be before year 10000 UTC");
  return at;
}

async function create(db: Queryable, request: Request, actor: string): Promise<Response> {
  const b = await body(request, 16 * 1024);
  const name = text_field(b.name, "name", NAME_MAX);
  if (typeof b.scope !== "string") throw new HttpError(422, "scope must be a string");
  const scope = tokens.parse_scope(b.scope);
  if (!scope) throw new HttpError(400, "scope must be read, admin or incident:write");
  let page_id: string | null = null;
  if (b.page_id !== undefined && b.page_id !== null) {
    if (typeof b.page_id !== "string") throw new HttpError(422, "page_id must be a string");
    if (!uuid(b.page_id)) throw new HttpError(400, "page_id must be a UUID");
    page_id = b.page_id.toLowerCase();
  }
  if (scope === "admin" && page_id !== null)
    throw new HttpError(400, "An admin key covers every page; page_id is only accepted for read and incident:write");
  if (scope === "incident:write" && page_id === null)
    throw new HttpError(400, "An incident:write key needs page_id");
  let reporter: tokens.Reporter | null = null;
  if (b.reporter !== undefined && b.reporter !== null) {
    if (typeof b.reporter !== "object" || Array.isArray(b.reporter))
      throw new HttpError(422, "reporter must be an object with agent_id and name");
    if (scope !== "incident:write") throw new HttpError(400, "reporter is only accepted with scope incident:write");
    reporter = {
      agentId: text_field(b.reporter.agent_id, "reporter.agent_id", NAME_MAX),
      name: text_field(b.reporter.name, "reporter.name", NAME_MAX),
    };
  }
  const expires_at = expiry(b.expires_at);
  if (page_id !== null) await one(db, "SELECT id FROM pages WHERE id=$1", [page_id], "page");
  const minted = await tokens.create(db, name, scope, page_id, actor, expires_at, reporter);
  return json({ ...view(minted.row), token: minted.token }, 201, NO_STORE);
}

/**
 * Handles /tokens and /tokens/{ident}. `actor` has already passed the admin
 * gate. Returns null for any other path.
 */
export async function apiTokens(
  db: Queryable,
  request: Request,
  url: URL,
  path: string,
  verb: string,
  actor: string,
): Promise<Response | null> {
  if (path === "/tokens") {
    if (verb === "POST") return create(db, request, actor);
    const all = url.searchParams.get("all");
    if (all !== null && all !== "true" && all !== "false")
      throw new HttpError(400, "all must be true or false");
    return json((await tokens.list(db, all === "true")).map(view), 200, NO_STORE);
  }
  const m = /^\/tokens\/([^/]+)$/.exec(path);
  if (!m) return null;
  const ident = m[1].toLowerCase();
  if (!IDENT.test(ident)) throw new HttpError(404, "token not found");
  if (verb === "GET") {
    const { rows: [row] } = await db.query<Row>(
      `SELECT id, ident, name, scope, page_id, created_by, created_at, expires_at, revoked_at,
        revoked_by, last_used_at, reporter FROM api_tokens WHERE ident=$1`, [ident]);
    if (!row) throw new HttpError(404, "token not found");
    return json(view(row), 200, NO_STORE);
  }
  // DELETE revokes and keeps the row, as the CLI does. Revoking twice is not an error.
  const outcome = await tokens.revoke(db, ident, actor);
  if (outcome === tokens.RevokeOutcome.NotFound) throw new HttpError(404, "token not found");
  return text("", 204, NO_STORE);
}
