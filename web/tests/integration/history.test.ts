import { describe, expect, it } from "vitest";
import { history_view } from "../../src/lib/server/history";
import { enabled, harness } from "./support";

describe.skipIf(!enabled)("paged calendar history, PostgreSQL 16", () => {
  const h = harness();
  const now = new Date("2026-10-28T09:00:00Z");
  const view = (id: string, query = "") => history_view(h.db(), id, new URLSearchParams(query), now);
  async function incident(page: string, end: string, title = "Recovered", withdrawn = false) {
    return (await h.db().query(`INSERT INTO incidents(page_id,title,status,started_at,resolved_at,withdrawn_at,withdrawn_by,withdrawn_reason)
      VALUES($1,$2,'resolved',$3::timestamptz-interval '1 hour',$3,$4,$5,$6) RETURNING id`,
      [page, title, end, withdrawn ? now : null, withdrawn ? "test" : null, withdrawn ? "false alarm" : null])).rows[0].id as string;
  }
  it("first/last boundaries retain three months, include empty months, and clamp invalid/out-of-range pages", async () => {
    const p = await h.page();
    await incident(p.id, "2025-08-01T00:00:00Z");
    await incident(p.id, "2026-10-01T00:00:00Z");
    const first = await view(p.id);
    expect(first).toMatchObject({ page: 1, pages: 5, range: "Aug 2026 – Oct 2026", starts: "August 2025" });
    expect(first.months.map((m) => m.label)).toEqual(["October 2026", "September 2026", "August 2026"]);
    expect(first.months[1].entries).toEqual([]);
    const last = await view(p.id, "page=5");
    expect(last).toMatchObject({ page: 5, pages: 5, range: "Aug 2025 – Oct 2025" });
    expect(last.months[2].entries).toHaveLength(1);
    for (const query of ["page=99999999999999999999999999999", "page=Infinity"])
      expect((await view(p.id, query)).page).toBe(5);
    for (const query of ["page=-2", "page=0", "page=nope", "page=-Infinity"])
      expect((await view(p.id, query)).page).toBe(1);
    expect((await view(p.id, "page=2.9")).page).toBe(2);
  });
  it("groups by UTC end month with inclusive start and exclusive end, never the server session timezone", async () => {
    const p = await h.page();
    const october = await incident(p.id, "2026-09-30T23:30:00-01:00", "October boundary");
    const september = await incident(p.id, "2026-10-01T00:30:00+01:00", "September boundary");
    const outside = await incident(p.id, "2026-08-01T00:30:00+01:00", "July boundary");
    const v = await view(p.id);
    expect(v.months[0].entries.map((i) => i.id)).toEqual([october]);
    expect(v.months[1].entries.map((i) => i.id)).toEqual([september]);
    expect(v.months.flatMap((m) => m.entries).some((e) => e.id === outside)).toBe(false);
    expect(v.months[0].entries[0].meta).toBe("Sep 30, 23:30 UTC – Oct 1, 00:30 UTC · 1h 0m");
    expect((await view(p.id, "page=2")).months[0].entries[0].id).toBe(outside);
  });
  it("returns all entries in only the selected window for progressive month disclosure, with batched newest-first updates", async () => {
    const p = await h.page();
    const ids: string[] = [];
    for (let n = 1; n <= 5; n++) ids.push(await incident(p.id, `2026-10-0${n}T12:00:00Z`, `Entry ${n}`));
    await incident(p.id, "2026-06-01T12:00:00Z", "Outside window");
    for (const [status, at] of [["investigating", "11:00"], ["monitoring", "11:30"], ["resolved", "12:00"]])
      await h.db().query(`INSERT INTO incident_updates(page_id,incident_id,status,body,created_at) VALUES($1,$2,$3,$3,$4)`, [p.id, ids[4], status, `2026-10-05T${at}:00Z`]);
    const entries = (await view(p.id)).months[0].entries;
    expect(entries).toHaveLength(5);
    expect(entries.map((e) => e.title)).toEqual(["Entry 5", "Entry 4", "Entry 3", "Entry 2", "Entry 1"]);
    expect(entries[0].latest).toMatchObject({ state: "Resolved", body: "resolved" });
    expect(entries[0].updates.map((u) => u.state)).toEqual(["Resolved", "Monitoring", "Investigating"]);
    expect(entries[0].updates[0].time).toBe("2026-10-05 12:00 UTC");
  });
  it("filters by same-page public component, hides retired component names/options and rejects missing/private/foreign IDs", async () => {
    const p = await h.page(), c = await h.component(p.id, "Public"), hidden = await h.component(p.id, "Retired");
    const source = await h.source(p.id, hidden);
    await h.db().query("UPDATE status_sources SET enabled=false WHERE id=$1", [source]);
    const foreign = await h.page(), fc = await h.component(foreign.id);
    const linked = await incident(p.id, "2026-10-10T12:00:00Z"), unlinked = await incident(p.id, "2025-01-01T12:00:00Z");
    for (const id of [c, hidden]) await h.db().query("INSERT INTO incident_components(page_id,incident_id,component_id) VALUES($1,$2,$3)", [p.id, linked, id]);
    const all = await view(p.id), filtered = await view(p.id, `component=${c}`);
    expect(all.components).toEqual([{ id: c, name: "Public" }]);
    expect(filtered.pages).toBe(all.pages);
    expect(filtered.months[0].entries.map((e) => e.id)).toEqual([linked]);
    expect(filtered.months[0].entries[0].meta).toContain("Affects Public");
    expect(filtered.months[0].entries[0].meta).not.toContain("Retired");
    expect((await view(p.id, `page=8&component=${c}`)).months.flatMap((m) => m.entries)).toEqual([]);
    for (const id of [hidden, fc, "bad-id", unlinked]) await expect(view(p.id, `component=${id}`)).rejects.toMatchObject({ status: 404 });
    // An explicit manual override restores the public-component rule.
    await h.db().query("UPDATE components SET status_override='operational' WHERE id=$1", [hidden]);
    expect((await view(p.id)).components).toHaveLength(2);
  });
  it("withdrawn and unresolved incidents do not appear or extend history; empty history still has three months", async () => {
    const p = await h.page();
    await incident(p.id, "2020-01-01T12:00:00Z", "Withdrawn", true);
    await h.db().query("INSERT INTO incidents(page_id,title,started_at) VALUES($1,'Open','2019-01-01')", [p.id]);
    const empty = await view(p.id, "page=100");
    expect(empty).toMatchObject({ page: 1, pages: 1, starts: null });
    expect(empty.months).toHaveLength(3);
    expect(empty.months.flatMap((m) => m.entries)).toEqual([]);
  });
  it("includes completed one-off maintenance and recorded recurring windows, without inventing future occurrences or duplicating the series", async () => {
    const p = await h.page(), c = await h.component(p.id, "Database");
    const one = (await h.db().query(`INSERT INTO maintenances(page_id,title,body,status,scheduled_start,scheduled_end)
      VALUES($1,'Upgrade','Work completed','completed','2026-10-02T22:00Z','2026-10-02T23:00Z') RETURNING id`, [p.id])).rows[0].id;
    const series = (await h.db().query(`INSERT INTO maintenances(page_id,title,body,status,rrule,scheduled_start,scheduled_end)
      VALUES($1,'Recurring','Recorded work','completed','FREQ=DAILY','2025-08-01T22:00Z','2025-08-01T23:00Z') RETURNING id`, [p.id])).rows[0].id;
    for (const id of [one, series]) await h.db().query("INSERT INTO maintenance_components(page_id,maintenance_id,component_id) VALUES($1,$2,$3)", [p.id, id, c]);
    for (const date of ["2025-08-01", "2026-10-03", "2026-10-29"])
      await h.db().query("INSERT INTO maintenance_occurrences(page_id,maintenance_id,starts_at,ends_at) VALUES($1,$2,$3,$4)", [p.id, series, `${date}T22:00Z`, `${date}T23:00Z`]);
    await h.db().query(`INSERT INTO maintenances(page_id,title,status,scheduled_start,scheduled_end) VALUES($1,'Scheduled','scheduled','2020-01-01','2020-01-02')`, [p.id]);
    const v = await view(p.id, `component=${c}`);
    expect(v).toMatchObject({ pages: 5, starts: "August 2025" });
    expect(v.months[0].count).toBe("2 maintenance");
    expect(v.months[0].entries.map((e) => e.id)).toEqual([series, one]);
    expect(v.months[0].entries[1]).toMatchObject({ kind: "maintenance", color: "#2f6fdb", latest: { state: "Completed", body: "Work completed" }, updates: [] });
    expect(v.months[0].entries[1].meta).toContain("Affects Database");
    const last = await view(p.id, "page=5");
    expect(last.months[2].entries).toHaveLength(1);
  });
});
