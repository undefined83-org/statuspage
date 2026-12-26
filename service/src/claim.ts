import type { Queryable } from '../../core/src/db.ts';
import { reconcileComponent } from '../../core/src/reconcile.ts';
import {
  run,
  SOURCE_KINDS,
  type SourceKind,
  type CheckResult,
} from './probe/index.ts';
import { explain } from './explain-err.ts';
import { log } from './log.ts';
export interface ClaimedCheck {
  id: string;
  source_id: string;
  component_id: string;
  page_id: string;
  kind: string;
  config: Record<string, unknown>;
  timeout_ms: number;
  claimed_at: string;
}
const CLAIM_SQL = `
WITH claimable AS (
    SELECT id FROM component_checks
    WHERE (claimed_at IS NULL OR claimed_at < now() - make_interval(secs => $2))
      AND due_at <= now()
    ORDER BY due_at
    FOR UPDATE SKIP LOCKED
    LIMIT $1
)
UPDATE component_checks cc SET claimed_at = now()
FROM claimable, status_sources s
WHERE cc.id = claimable.id AND s.id = cc.source_id
RETURNING cc.id, cc.source_id, cc.component_id, cc.page_id, s.kind, s.config, s.timeout_ms, cc.claimed_at::text AS claimed_at
`;
export async function claimBatch(
  db: Queryable,
  batch = 16,
  staleAfterMs = 60000,
): Promise<ClaimedCheck[]> {
  return (await db.query<ClaimedCheck>(CLAIM_SQL, [batch, staleAfterMs / 1000]))
    .rows;
}
export async function complete(
  db: Queryable,
  check: ClaimedCheck,
  result: CheckResult,
): Promise<boolean> {
  const rows = await db.query(
    `WITH del AS (
    DELETE FROM component_checks WHERE id = $1 AND claimed_at = $2 RETURNING id
  ), ins AS (
    INSERT INTO component_checks_history (source_id, component_id, page_id, status, latency_ms, detail)
    SELECT $3, $4, $5, $6, $7, $8 WHERE EXISTS (SELECT 1 FROM del) RETURNING id
  ) SELECT id FROM ins`,
    [
      check.id,
      check.claimed_at,
      check.source_id,
      check.component_id,
      check.page_id,
      result.status,
      result.latency_ms,
      result.detail,
    ],
  );
  return !!rows.rowCount;
}
export async function processCheck(
  db: Queryable,
  check: ClaimedCheck,
  waits?: readonly number[],
): Promise<void> {
  if (!SOURCE_KINDS.includes(check.kind as SourceKind)) {
    log.warn(
      { sourceId: check.source_id, kind: check.kind },
      'unknown_source_kind_dropped',
    );
    await db.query('DELETE FROM component_checks WHERE id = $1', [check.id]);
    return;
  }
  const result = await run(
    check.kind as SourceKind,
    check.config,
    Math.max(0, check.timeout_ms),
    waits,
  );
  if (await complete(db, check, result))
    await reconcileComponent(db, check.component_id);
}
export async function drain(db: Queryable): Promise<void> {
  const batch = await claimBatch(db);
  const results = await Promise.allSettled(
    batch.map((check) => processCheck(db, check)),
  );
  results.forEach((r, i) => {
    if (r.status !== 'rejected') return;
    const { id: checkId, component_id: componentId, kind } = batch[i];
    log.error(
      { err: explain('probe_reconcile', r.reason), checkId, componentId, kind },
      'probe_reconcile_failed',
    );
  });
}
