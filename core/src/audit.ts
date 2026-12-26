import {json_encode} from './json.ts';
import type { Queryable } from './db.ts';
export async function record(db: Queryable,page_id: string,actor: string,action: string,entity_type: string,
  entity_id: string | null,before: unknown | null,after: unknown | null,
  // "lock": stamp the entry when it is written, not when the transaction began, so
  // entries written under a row lock sort in the order the lock serialized them.
  at: "transaction" | "lock" = "transaction"): Promise<void> {
  await db.query(`INSERT INTO audit_log (page_id,actor,action,entity_type,entity_id,before,after,created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,${at === "lock" ? "clock_timestamp()" : "now()"})`,[page_id,actor,action,entity_type,entity_id,
    before === null ? null : json_encode(before),after === null ? null : json_encode(after)]);
}
