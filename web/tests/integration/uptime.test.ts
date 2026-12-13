import { describe, it, expect } from "vitest";
import { enabled, harness } from "./support";
import type { Queryable } from "@status-page/core/db";
import { page_by_slug, page_view } from "../../src/lib/server/contract";
const DAY = 86400000;
describe.skipIf(!enabled)(
  "uptime from component_observation_days (status-page#29)",
  () => {
    const h = harness();
    it("counts checks inside the ninety series days and nothing older", async () => {
      const p = await h.page(),
        c = await h.component(p.id),
        s = await h.source(p.id, c);
      for (const st of [
        "operational",
        "operational",
        "operational",
        "degraded",
      ])
        await h.observe(p.id, c, s, new Date(Date.now() - 2 * DAY), st);
      // Day 91 is outside the bars, so it is outside the figure.
      await h.observe(
        p.id,
        c,
        s,
        new Date(Date.now() - 91 * DAY),
        "major_outage",
      );
      const v = (await h.view(p.slug)).groups.flatMap((g) => g.components)[0];
      expect(v.uptime).toEqual({ pct: "75.00", window_days: 90 });
    });
    it("is the sum of the days the bars show", async () => {
      const p = await h.page(),
        c = await h.component(p.id),
        s = await h.source(p.id, c);
      await h.observe(
        p.id,
        c,
        s,
        new Date(Date.now() - 40 * DAY),
        "major_outage",
      );
      await h.observe(p.id, c, s, new Date(Date.now() - DAY), "operational");
      await h.observe(p.id, c, s, new Date(), "operational");
      const v = (await h.view(p.slug)).groups.flatMap((g) => g.components)[0];
      expect(v.days.reduce((n, d) => n + (d.measured?.checks ?? 0), 0)).toBe(3);
      expect(v.uptime?.pct).toBe("66.67");
    });
    it("a component with no checks has no figure", async () => {
      const p = await h.page();
      await h.component(p.id);
      const v = (await h.view(p.slug)).groups.flatMap((g) => g.components)[0];
      expect(v.uptime).toBeNull();
    });
    // Cost, not duration: the buffers a render reads must not grow with the
    // history table. Doubling the checks must leave them where they were; a
    // raw history scan doubles them.
    it("reads the same buffers whatever the history table holds", async () => {
      const p = await h.page(),
        db = h.db(),
        ids: [string, string][] = [];
      for (let i = 0; i < 3; i++) {
        const c = await h.component(p.id, "C" + i);
        ids.push([c, await h.source(p.id, c)]);
      }
      const seed = (from: number) =>
        Promise.all(
          ids.map(([c, s]) =>
            db.query(
              `INSERT INTO component_checks_history(page_id,component_id,source_id,observed_at,status)
               SELECT $1,$2,$3,now()-make_interval(secs=>g*120),'operational' FROM generate_series($4::int,$4::int+29999) g`,
              [p.id, c, s, from],
            ),
          ),
        );
      const buffers = async () => {
        // Measure live rows: the rollup triggers rewrite day rows on every
        // insert, and the dead versions are autovacuum's, not the query's.
        await db.query(
          "VACUUM ANALYZE component_checks_history, component_observation_days",
        );
        const seen: [string, unknown[]][] = [],
          rec = {
            query: (sql: string, args?: unknown[]) => {
              seen.push([sql, args ?? []]);
              return db.query(sql, args);
            },
          } as unknown as Queryable;
        const [id, name, brand, dark] = (await page_by_slug(db, p.slug))!;
        await page_view(rec, id, p.slug, name, brand, dark);
        let total = 0;
        for (const [sql, args] of seen) {
          const plan = (
            await db.query(
              `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`,
              args,
            )
          ).rows[0]["QUERY PLAN"][0].Plan;
          total += plan["Shared Hit Blocks"] + plan["Shared Read Blocks"];
        }
        return total;
      };
      await seed(1);
      const small = await buffers();
      await seed(30000);
      const large = await buffers();
      expect(large, `${small} -> ${large} buffers`).toBeLessThan(
        small * 1.2 + 10,
      );
    }, 120000);
  },
);
