import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { one, type Queryable } from './db.ts';
export const TOKEN_PREFIX = 'spat_p_';
export const Scope = { Read: 'read', Admin: 'admin', IncidentWrite: 'incident:write' } as const;
export type Scope = typeof Scope[keyof typeof Scope];
export function parse_scope(value: string): Scope | null { return value === 'read' || value === 'admin' || value === 'incident:write' ? value : null; }
export interface Reporter { agentId: string; name: string }
export interface TokenRow {
  id: string; ident: string; name: string; scope: string; page_id: string | null; created_by: string; reporter: Reporter | null;
  created_at: Date; expires_at: Date | null; revoked_at: Date | null; revoked_by: string | null; last_used_at: Date | null;
}
export interface Minted { token: string; row: TokenRow }
export interface Verified { ident: string; scope: Scope; page_id: string | null }
export const RevokeOutcome = { Revoked: 'revoked', AlreadyRevoked: 'already_revoked', NotFound: 'not_found' } as const;
export type RevokeOutcome = typeof RevokeOutcome[keyof typeof RevokeOutcome];
const ROW_COLS = 'id, ident, name, scope, page_id, created_by, created_at, expires_at, revoked_at, revoked_by, last_used_at, reporter';
export function sha256_hex(input: string): string { return createHash('sha256').update(input).digest('hex'); }
export function parse_token(presented: string): [string, string] | null {
  if (!presented.startsWith(TOKEN_PREFIX)) return null;
  const rest = presented.slice(TOKEN_PREFIX.length), split = rest.indexOf('_');
  return split <= 0 || split === rest.length - 1 ? null : [rest.slice(0, split), rest.slice(split + 1)];
}
export async function create(db: Queryable, name: string, scope: Scope, page_id: string | null,
  created_by: string, expires_at: Date | null, reporter: Reporter | null = null): Promise<Minted> {
  if (scope === 'incident:write' && !page_id) throw new Error('incident:write requires a page');
  if (reporter && (scope !== 'incident:write' || !reporter.agentId.trim() || !reporter.name.trim()))
    throw new Error('reporter requires incident:write and nonempty agentId and name');
  const ident = randomBytes(8).toString('hex'), secret = randomBytes(32).toString('base64url');
  const row = await one<TokenRow>(db, `INSERT INTO api_tokens (ident, secret_hash, name, scope, page_id, created_by, expires_at, reporter)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${ROW_COLS}`, [ident,sha256_hex(secret),name,scope,page_id,created_by,expires_at,reporter === null ? null : JSON.stringify(reporter)]);
  return { row, token: `${TOKEN_PREFIX}${ident}_${secret}` };
}
export async function list(db: Queryable, include_revoked: boolean): Promise<TokenRow[]> {
  return (await db.query<TokenRow>(`SELECT ${ROW_COLS} FROM api_tokens ${include_revoked ? '' : 'WHERE revoked_at IS NULL'} ORDER BY created_at DESC`)).rows;
}
export async function revoke(db: Queryable, ident: string, revoked_by: string): Promise<RevokeOutcome> {
  // One conditional write: two concurrent revokes cannot both stamp the row, so the
  // first caller's revoked_by/revoked_at stay (status-page#32 review).
  const {rowCount} = await db.query('UPDATE api_tokens SET revoked_at=now(), revoked_by=$2 WHERE ident=$1 AND revoked_at IS NULL',[ident,revoked_by]);
  if (rowCount) return RevokeOutcome.Revoked;
  const {rows:[row]} = await db.query('SELECT 1 FROM api_tokens WHERE ident=$1',[ident]);
  return row ? RevokeOutcome.AlreadyRevoked : RevokeOutcome.NotFound;
}
export async function verify(db: Queryable, presented: string): Promise<Verified | null> {
  const parsed = parse_token(presented); if (!parsed) return null;
  const [ident,secret] = parsed;
  const {rows:[row]} = await db.query('SELECT secret_hash,scope,page_id,expires_at,revoked_at FROM api_tokens WHERE ident=$1',[ident]);
  if (!row || row.revoked_at !== null || (row.expires_at !== null && row.expires_at <= new Date())) return null;
  const actual = Buffer.from(sha256_hex(secret)), stored = Buffer.from(row.secret_hash);
  if (actual.length !== stored.length || !timingSafeEqual(actual,stored)) return null;
  const scope = parse_scope(row.scope); if (!scope) return null;
  await db.query('UPDATE api_tokens SET last_used_at=now() WHERE ident=$1',[ident]).catch(() => {});
  return { ident,scope,page_id:row.page_id };
}
