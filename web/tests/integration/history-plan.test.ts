import { mkdir, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { HISTORY_FIRST, HISTORY_UPDATES, history_entries_sql } from "../../src/lib/server/history";
import { enabled, harness } from "./support";

describe.skipIf(!enabled)("history query plans, PostgreSQL 16", () => {
  const h = harness();
  it("bounds archive reads with indexes and batches updates without touching observations", async () => {
    const p = await h.page(), c = await h.component(p.id, "API");
    await h.db().query(`INSERT INTO incidents(page_id,title,status,started_at,resolved_at)
      SELECT $1,'Synthetic incident '||n,'resolved',
        '2026-10-28T00:00Z'::timestamptz-n*interval '12 hours'-interval '1 hour',
        '2026-10-28T00:00Z'::timestamptz-n*interval '12 hours'
      FROM generate_series(1,12000) n`, [p.id]);
    await h.db().query(`INSERT INTO incident_components(page_id,incident_id,component_id)
      SELECT page_id,id,$2 FROM incidents WHERE page_id=$1`, [p.id, c]);
    await h.db().query(`INSERT INTO incident_updates(page_id,incident_id,status,body,created_at)
      SELECT i.page_id,i.id,CASE WHEN n=3 THEN 'resolved' ELSE 'investigating' END,'Synthetic update',
        i.started_at+n*interval '20 minutes' FROM incidents i CROSS JOIN generate_series(1,3) n WHERE i.page_id=$1`, [p.id]);
    await h.db().query(`INSERT INTO maintenances(page_id,title,status,scheduled_start,scheduled_end)
      SELECT $1,'Synthetic maintenance '||n,'completed',
        '2026-10-28T00:00Z'::timestamptz-n*interval '144 hours'-interval '1 hour',
        '2026-10-28T00:00Z'::timestamptz-n*interval '144 hours'
      FROM generate_series(1,1000) n`, [p.id]);
    await h.db().query(`INSERT INTO maintenance_components(page_id,maintenance_id,component_id)
      SELECT page_id,id,$2 FROM maintenances WHERE page_id=$1`, [p.id, c]);
    const series = (await h.db().query(`INSERT INTO maintenances(page_id,title,status,rrule,scheduled_start,scheduled_end)
      VALUES($1,'Synthetic series','scheduled','FREQ=DAILY','2010-01-01T00:00Z','2010-01-01T01:00Z') RETURNING id`, [p.id])).rows[0].id;
    await h.db().query("INSERT INTO maintenance_components(page_id,maintenance_id,component_id) VALUES($1,$2,$3)", [p.id, series, c]);
    await h.db().query(`INSERT INTO maintenance_occurrences(page_id,maintenance_id,starts_at,ends_at)
      SELECT $1,$2,'2026-10-28T00:00Z'::timestamptz-n*interval '24 hours'-interval '1 hour',
        '2026-10-28T00:00Z'::timestamptz-n*interval '24 hours' FROM generate_series(1,6000) n`, [p.id, series]);
    await h.db().query("ANALYZE");
    const at = new Date("2026-10-28T09:00:00Z");
    const args = [p.id, new Date("2026-08-01T00:00:00Z"), new Date("2026-11-01T00:00:00Z"), at];
    const entries = (await h.db().query(history_entries_sql(false), args)).rows;
    const ids = entries.filter((r) => r.kind === "incident").map((r) => r.id);
    const queries: [string, string, unknown[]][] = [
      ["first", HISTORY_FIRST, [p.id, at]],
      ["page", history_entries_sql(false), args],
      ["filtered-page", history_entries_sql(true), [...args, c]],
      ["updates", HISTORY_UPDATES, [p.id, ids]],
    ];
    const summary: Record<string, unknown> = {};
    for (const [name, sql, params] of queries) {
      const plan = (await h.db().query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params)).rows[0]["QUERY PLAN"][0];
      const json = JSON.stringify(plan);
      expect(json).not.toContain("component_checks_history");
      expect(json).not.toContain("component_observation_days");
      if (name === "first" || name.includes("page")) {
        for (const index of ["incidents_history_page_end_idx", "maintenances_history_page_end_idx", "maintenance_occurrences_page_end_idx"])
          expect(json).toContain(index);
      } else expect(json).toContain("incident_updates_incident_idx");
      summary[name] = { execution_ms: plan["Execution Time"], rows: plan.Plan["Actual Rows"], shared_hit_blocks: plan.Plan["Shared Hit Blocks"] };
      if (process.env.STATUS_PAGE_HISTORY_EXPLAIN_DIR) {
        await mkdir(process.env.STATUS_PAGE_HISTORY_EXPLAIN_DIR, { recursive: true });
        await writeFile(`${process.env.STATUS_PAGE_HISTORY_EXPLAIN_DIR}/${name}.json`, JSON.stringify(plan, null, 2));
      }
    }
    expect(entries).toHaveLength(278);
    expect(ids).toHaveLength(176);
    console.log("history EXPLAIN: 12000 incidents, 36000 updates, 1001 maintenances, 6000 occurrences", JSON.stringify(summary));
  // Seeds 12000 incidents and 6000 occurrences: 2.5 s locally, 13-29 s on shared CI pods.
  }, 120000);
});
