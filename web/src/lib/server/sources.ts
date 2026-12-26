// A component's status checks ("sources"): add, list, change, stop, restart.
// There is no delete: a source owns its check history, which is the
// component's uptime. Stopping it keeps both.
import { reconcile_component } from "@status-page/core/reconcile";
import { SOURCE_KIND } from "../contract/schemas";
import { tx, type Queryable } from "./db";
import { HttpError, json, one, required, within } from "./http";
import { notify, record } from "./mutations";

const NO_STORE = { "cache-control": "private, no-store" };

const SELECT = `SELECT s.id,s.component_id,s.kind,s.config,s.interval_seconds,s.timeout_ms,s.enabled,
    CASE WHEN h.observed_at IS NOT NULL THEN jsonb_build_object('status',h.status,'latency_ms',h.latency_ms,
      'observed_at',to_char(h.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      'detail',CASE WHEN jsonb_typeof(h.detail)='object' THEN h.detail END) END AS last_check
  FROM status_sources s LEFT JOIN LATERAL (
    SELECT status,latency_ms,observed_at,detail FROM component_checks_history
    WHERE source_id=s.id ORDER BY observed_at DESC LIMIT 1) h ON true`;

type Body = Record<string, unknown> & { interval_seconds?: number | null; timeout_ms?: number | null };

function checkLimits(b: Body) {
  within(b.interval_seconds, "interval_seconds", 5, 86_400);
  within(b.timeout_ms, "timeout_ms", 100, 60_000);
}

export async function createSource(db: Queryable, component: string, b: Body, actor: string): Promise<Response> {
  required(b.kind, "kind");
  const kind = b.kind;
  if (!(SOURCE_KIND as readonly string[]).includes(kind)) throw new HttpError(400, "unknown source kind");
  if (!("config" in b)) throw new HttpError(422, "missing field `config`");
  checkLimits(b);
  const source = await tx(db, async (c) => {
    const { page_id } = await one(c, "SELECT page_id FROM components WHERE id=$1", [component], "component");
    const out = (
      await c.query(
        `INSERT INTO status_sources(component_id,page_id,kind,config,interval_seconds,timeout_ms)
         VALUES($1,$2,$3,$4,coalesce($5,60),coalesce($6,5000)) RETURNING id`,
        [component, page_id, kind, JSON.stringify(b.config), b.interval_seconds ?? null, b.timeout_ms ?? null],
      )
    ).rows[0];
    await record(c, page_id, actor, "create", "status_source", out.id, null, { kind, component_id: component });
    return out;
  });
  return json(source, 201);
}

export async function listSources(db: Queryable, page: string): Promise<Response> {
  await one(db, "SELECT id FROM pages WHERE id=$1", [page], "page");
  const { rows } = await db.query(`${SELECT} WHERE s.page_id=$1 ORDER BY s.component_id,s.created_at,s.id`, [page]);
  return json(rows, 200, NO_STORE);
}

export async function updateSource(db: Queryable, source: string, b: Body, actor: string): Promise<Response> {
  checkLimits(b);
  return tx(db, async (c) => {
    // NO KEY UPDATE: a check that is just storing its result does not wait.
    const old = await one(
      c,
      `SELECT s.component_id,s.page_id,s.config,s.interval_seconds,s.timeout_ms,s.enabled,p.slug
       FROM status_sources s JOIN pages p ON p.id=s.page_id WHERE s.id=$1 FOR NO KEY UPDATE OF s`,
      [source],
      "source",
    );
    const next = {
      interval_seconds: b.interval_seconds ?? old.interval_seconds,
      timeout_ms: b.timeout_ms ?? old.timeout_ms,
      enabled: b.enabled ?? old.enabled,
    };
    const config = JSON.stringify(b.config ?? old.config);
    // next_due_at: a changed or restarted check runs at once, not an interval later.
    const { config_changed } = (
      await c.query(
        `UPDATE status_sources s SET config=$2::jsonb,interval_seconds=$3,timeout_ms=$4,enabled=$5,next_due_at=now()
         FROM (SELECT config FROM status_sources WHERE id=$1) o WHERE s.id=$1 RETURNING o.config<>s.config AS config_changed`,
        [source, config, next.interval_seconds, next.timeout_ms, next.enabled],
      )
    ).rows[0];
    // The log says that the config changed, not what it holds: page owners read
    // the log, and only global admins may see where a check connects.
    const { interval_seconds, timeout_ms, enabled } = old;
    await record(c, old.page_id, actor, "update", "status_source", source,
      { interval_seconds, timeout_ms, enabled }, { ...next, config_changed });
    if (enabled !== next.enabled) {
      // A stopped check no longer counts. A restarted one counts from its next
      // result, seconds away, so its old result is not shown as current.
      if (!next.enabled) await reconcile_component(c, old.component_id);
      // A component whose checks are all stopped leaves the public page.
      await notify(c, old.page_id, old.component_id, old.slug, "component", "layout");
    }
    return json(await one(c, `${SELECT} WHERE s.id=$1`, [source], "source"), 200, NO_STORE);
  });
}
