// Integration-scope/metadata extension around the core read/admin verifier.
import {
  verify as core_verify,
  parse_token,
  sha256_hex,
} from "@status-page/core/api_token";
import type { Queryable } from "../db";
import { equal } from "../session";
export async function verify(pool: Queryable, presented: string) {
  const parsed = parse_token(presented);
  if (!parsed) return null;
  const row = (
    await pool.query("SELECT * FROM api_tokens WHERE ident=$1", [parsed[0]])
  ).rows[0];
  if (
    !row ||
    row.revoked_at ||
    (row.expires_at && new Date(row.expires_at).getTime() <= Date.now())
  )
    return null;
  if (!equal(row.secret_hash, sha256_hex(parsed[1]))) return null;
  if (row.scope !== "incident:write")
    return (await core_verify(pool, presented)) ? row : null;
  await pool
    .query("UPDATE api_tokens SET last_used_at=now() WHERE id=$1", [row.id])
    .catch(() => {});
  return row;
}
