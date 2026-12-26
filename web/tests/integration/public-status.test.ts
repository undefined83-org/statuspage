import { describe, it, expect, vi } from "vitest";
import { enabled, harness } from "./support";
import { public_route, public_status } from "../../src/lib/server/public-status";
import { scheduled_maintenances_at } from "../../src/lib/server/contract";

type Listed = { id: string; status: string; scheduled_for: string };

describe.skipIf(!enabled)("public Statuspage API and feeds, PostgreSQL 16", () => {
  const h = harness();
  async function get(path: string, now?: Date) {
    const route = public_route(path);
    if (!route) throw new Error("not a public API/feed route");
    return public_status(h.db(), new Request("https://host-is-untrusted.example" + path), route, now);
  }
  async function open(page_id: string, title: string, extra = {}) {
    const r = await h.call(`/api/v1/pages/${page_id}/incidents`, "POST", {
      title, body: `${title} update <&> "quoted"`, ...extra,
    });
    expect(r.status).toBe(201);
    return (await r.json()).id as string;
  }
  it("isolates every route by page, omits withdrawn incidents and private fields, and keeps multiple public components", async () => {
    const a = await h.page("a"), b = await h.page("b");
    vi.stubEnv("STATUS_PAGE_ROOT_SLUG", a.slug);
    const group = (await h.db().query("INSERT INTO component_groups(page_id,name) VALUES($1,'Services') RETURNING id", [a.id])).rows[0].id;
    const hiddenGroup = (await h.db().query("INSERT INTO component_groups(page_id,name) VALUES($1,'Hidden group') RETURNING id", [a.id])).rows[0].id;
    const c1 = await h.component(a.id, "API", group), c2 = await h.component(a.id, "Web", group);
    const hidden = await h.component(a.id, "Retired component", hiddenGroup);
    const source = await h.source(a.id, hidden);
    await h.db().query("UPDATE status_sources SET enabled=false,config=$3 WHERE id=$1 AND page_id=$2", [
      source, a.id, JSON.stringify({ url: "https://private-probe.example/secret" }),
    ]);
    const own = await open(a.id, "Own incident", { component_ids: [c1, c2, hidden], impact: "major" });
    const foreign = await open(b.id, "Foreign incident");
    const withdrawn = await open(a.id, "Withdrawn incident", { impact: "critical" });
    expect((await h.call(`/api/v1/incidents/${withdrawn}/withdraw`, "POST", { reason: "Not real" })).status).toBe(200);
    await h.db().query("UPDATE incidents SET reporter=$3 WHERE id=$1 AND page_id=$2", [
      own, a.id, JSON.stringify({ agentId: "private-agent", name: "Private reporter" }),
    ]);
    await h.db().query("UPDATE incident_updates SET reporter=$3 WHERE incident_id=$1 AND page_id=$2", [
      own, a.id, JSON.stringify({ agentId: "private-update-agent", name: "Private update reporter" }),
    ]);
    await h.call(`/api/v1/pages/${b.id}/maintenances`, "POST", {
      title: "Foreign maintenance", scheduled_start: "2099-01-01T00:00:00Z", scheduled_end: "2099-01-01T01:00:00Z",
    });
    for (const endpoint of [
      "summary.json", "status.json", "components.json", "incidents.json", "incidents/unresolved.json",
      "scheduled-maintenances.json", "scheduled-maintenances/upcoming.json", "scheduled-maintenances/active.json",
    ]) {
      const response = await get(`/api/v2/${endpoint}`);
      expect(response.status).toBe(200);
      const payload = await response.json(), serialized = JSON.stringify(payload);
      expect(payload.page).toMatchObject({ id: a.id, url: "https://status.example" });
      for (const secret of [b.id, foreign, withdrawn, "Foreign", "Withdrawn", hidden, "Retired", hiddenGroup, "Hidden group", "private-agent", "private-update-agent", "reporter", "audit", "subscriber", "token", "probe", "config"])
        expect(serialized).not.toContain(secret);
      if (payload.incidents) {
        expect(payload.incidents).toHaveLength(1);
        expect(payload.incidents[0]).toMatchObject({ id: own, impact: "major", shortlink: `https://status.example/incidents/${own}` });
        expect(payload.incidents[0].components.map((c: any) => c.id).sort()).toEqual([c1, c2].sort());
        expect(payload.incidents[0].incident_updates[0].body).toContain("Own incident update");
      }
      if (payload.components) expect(payload.components.find((c: any) => c.id === group))
        .toMatchObject({ group: true, components: [c1, c2] });
      if (payload.status) expect(payload.status.indicator).toBe("major");
    }
    for (const format of ["rss", "atom"]) {
      const xml = await (await get(`/history.${format}`)).text();
      expect(xml).toContain(own);
      expect(xml).toContain("Own incident update &lt;&amp;&gt; &quot;quoted&quot;");
      for (const secret of [foreign, withdrawn, "Foreign", "Withdrawn", "private-agent", "Retired"])
        expect(xml).not.toContain(secret);
    }
    const other = await (await get("/b/api/v2/incidents.json")).json();
    expect(other.incidents.map((i: any) => i.id)).toEqual([foreign]);
    expect(await (await get("/b/history.rss")).text()).not.toContain(own);
  });
  it("summary and unresolved exclude resolved incidents; both feeds retain them with stable URLs", async () => {
    const p = await h.page("timeline");
    const active = await open(p.id, "Active"), resolved = await open(p.id, "Resolved");
    await h.call(`/api/v1/incidents/${resolved}/updates`, "POST", { status: "resolved", body: "Fixed" });
    for (const endpoint of ["summary.json", "incidents/unresolved.json"]) {
      const payload = await (await get(`/timeline/api/v2/${endpoint}`)).json();
      expect(payload.incidents.map((i: any) => i.id)).toEqual([active]);
    }
    const payload = await (await get("/timeline/api/v2/incidents.json")).json();
    expect(payload.incidents).toHaveLength(2);
    const incident = payload.incidents.find((i: any) => i.id === resolved);
    expect(incident.status).toBe("resolved");
    expect(incident.resolved_at).not.toBeNull();
    expect(incident.incident_updates.map((u: any) => u.status)).toEqual(["resolved", "investigating"]);
    for (const format of ["rss", "atom"]) {
      const xml = await (await get(`/timeline/history.${format}`)).text();
      expect(xml).toContain(`https://status.example/timeline/incidents/${resolved}`);
      expect(xml).toContain(active);
      expect(xml).toContain("Fixed");
    }
  });
  it("returns exactly the newest 50 incidents and feed entries", async () => {
    const p = await h.page("limit");
    await h.db().query(`INSERT INTO incidents(page_id,title,created_at)
      SELECT $1,'Incident '||n,'2026-10-01T00:00:00Z'::timestamptz+n*interval '1 minute'
      FROM generate_series(1,55) n`, [p.id]);
    const payload = await (await get("/limit/api/v2/incidents.json")).json();
    expect(payload.incidents).toHaveLength(50);
    expect(payload.incidents[0].name).toBe("Incident 55");
    expect(payload.incidents[49].name).toBe("Incident 6");
    for (const format of ["rss", "atom"]) {
      const xml = await (await get(`/limit/history.${format}`)).text();
      expect(xml.match(format === "rss" ? /<item>/g : /<entry>/g)).toHaveLength(50);
      expect(xml.indexOf("Incident 55")).toBeLessThan(xml.indexOf("Incident 6"));
      expect(xml).not.toContain("<title>Incident 5</title>");
    }
  });
  it("exposes the same current and next recurring windows as the public page, and filters active/upcoming", async () => {
    const p = await h.page("recurring"), c = await h.component(p.id);
    const r = await h.call(`/api/v1/pages/${p.id}/maintenances`, "POST", {
      title: "Nightly", body: "Routine", scheduled_start: "2026-09-01T02:00:00Z",
      scheduled_end: "2026-09-01T02:45:00Z", rrule: "FREQ=DAILY", component_ids: [c],
    });
    expect(r.status).toBe(201);
    const { id } = await r.json(), now = new Date("2026-10-01T02:15:00Z");
    const publicWindows = await scheduled_maintenances_at(h.db(), p.id, now);
    const all = (await (await get("/recurring/api/v2/scheduled-maintenances.json", now)).json()).scheduled_maintenances;
    expect(all.map((m: any) => m.id)).toEqual(publicWindows.map((w) => w.key));
    expect(all.map((m: any) => m.scheduled_for)).toEqual(["2026-10-01T02:00:00.000Z", "2026-10-02T02:00:00.000Z"]);
    expect(all[0]).toMatchObject({ status: "in_progress", impact: "maintenance", components: [{ id: c }], shortlink: `https://status.example/recurring/maintenances/${id}` });
    for (const [filter, status] of [["active", "in_progress"], ["upcoming", "scheduled"]]) {
      const items = (await (await get(`/recurring/api/v2/scheduled-maintenances/${filter}.json`, now)).json()).scheduled_maintenances;
      expect(items).toHaveLength(1);
      expect(items[0].status).toBe(status);
    }
    // Recorded past occurrences are listed as completed after the open windows. One that
    // ended early replaces the computed current window with the same id; one still ahead is not listed.
    await h.db().query(
      `INSERT INTO maintenance_occurrences (maintenance_id,page_id,starts_at,ends_at)
       VALUES ($1,$2,'2026-09-30T02:00:00Z','2026-09-30T02:45:00Z'),($1,$2,'2026-10-01T02:00:00Z','2026-10-01T02:10:00Z'),
         ($1,$2,'2026-10-02T02:00:00Z','2026-10-02T02:45:00Z')`,
      [id, p.id]);
    const withPast: Listed[] = (await (await get("/recurring/api/v2/scheduled-maintenances.json", now)).json()).scheduled_maintenances;
    expect(withPast.map((m) => [m.scheduled_for, m.status])).toEqual([
      ["2026-10-02T02:00:00.000Z", "scheduled"], ["2026-10-01T02:00:00.000Z", "completed"],
      ["2026-09-30T02:00:00.000Z", "completed"],
    ]);
    expect(new Set(withPast.map((m) => m.id)).size).toBe(3);
    expect(withPast[1].id).toBe(publicWindows[0].key);
    // Pushed out of the 50 newest completions, the early end still keeps the window from coming back as open.
    await h.db().query(`INSERT INTO maintenance_occurrences (maintenance_id,page_id,starts_at,ends_at)
      SELECT $1,$2,timestamptz '2026-10-01T02:10:00Z'+n*interval '1 second',timestamptz '2026-10-01T02:11:00Z'+n*interval '1 second'
      FROM generate_series(1,50) n`, [id, p.id]);
    const crowded: Listed[] = (await (await get("/recurring/api/v2/scheduled-maintenances.json", now)).json()).scheduled_maintenances;
    expect(crowded).toHaveLength(50);
    expect(crowded.map((m) => m.status).filter((x: string) => x !== "completed")).toEqual(["scheduled"]);
    expect(crowded.some((m) => m.id === publicWindows[0].key)).toBe(false);
    await h.db().query("DELETE FROM maintenance_occurrences WHERE maintenance_id=$1 AND starts_at>'2026-10-01T02:10:00Z' AND starts_at<'2026-10-02Z'", [id]);
    expect(withPast[2]).toMatchObject({
      id: `${id}-${Date.parse("2026-09-30T02:00:00Z") / 1000}`, name: "Nightly", impact: "maintenance",
      scheduled_for: "2026-09-30T02:00:00.000Z", scheduled_until: "2026-09-30T02:45:00.000Z",
      resolved_at: "2026-09-30T02:45:00.000Z", components: [{ id: c }],
      shortlink: `https://status.example/recurring/maintenances/${id}`,
      incident_updates: [{ status: "completed", body: "Routine" }],
    });
    await h.db().query("DELETE FROM maintenance_occurrences WHERE maintenance_id=$1", [id]);
    // A completed series is absent, as in public history: only its recorded occurrences are listed.
    expect((await h.call(`/api/v1/maintenances/${id}`, "PATCH", {
      title: "Completed nightly", scheduled_start: "2026-09-01T02:00:00Z",
      scheduled_end: "2026-09-01T02:45:00Z", status: "completed",
    })).status).toBe(200);
    expect((await (await get("/recurring/api/v2/scheduled-maintenances.json", now)).json()).scheduled_maintenances).toEqual([]);
    for (const filter of ["active", "upcoming"])
      expect((await (await get(`/recurring/api/v2/scheduled-maintenances/${filter}.json`, now)).json()).scheduled_maintenances).toEqual([]);
    expect(await (await get("/recurring/history.atom", now)).text()).not.toContain("Nightly");
  });
  it("keeps public one-off scheduled/verifying windows and hides completed maintenance", async () => {
    const p = await h.page("one-off");
    const now = new Date("2026-10-01T12:00:00Z");
    const window = { title: "One-off", scheduled_start: "2026-10-02T02:00:00Z", scheduled_end: "2026-10-02T03:00:00Z", auto_complete: false };
    const created = await h.call(`/api/v1/pages/${p.id}/maintenances`, "POST", window);
    expect(created.status).toBe(201);
    const { id } = await created.json();
    const upcoming = (await (await get("/one-off/api/v2/scheduled-maintenances/upcoming.json", now)).json()).scheduled_maintenances;
    expect(upcoming).toMatchObject([{ id, status: "scheduled", scheduled_for: "2026-10-02T02:00:00.000Z" }]);
    expect((await h.call(`/api/v1/maintenances/${id}`, "PATCH", { ...window, status: "verifying" })).status).toBe(200);
    const active = (await (await get("/one-off/api/v2/scheduled-maintenances/active.json", now)).json()).scheduled_maintenances;
    expect(active).toMatchObject([{ id, status: "verifying", incident_updates: [{ id: `${id}-announcement` }] }]);
    expect((await h.call(`/api/v1/maintenances/${id}`, "PATCH", { ...window, status: "completed" })).status).toBe(200);
    expect((await (await get("/one-off/api/v2/summary.json", now)).json()).scheduled_maintenances).toEqual([]);
    expect((await (await get("/one-off/api/v2/scheduled-maintenances.json", now)).json()).scheduled_maintenances)
      .toMatchObject([{ id, status: "completed", scheduled_until: "2026-10-02T03:00:00.000Z" }]);
  });
  it("lists the 50 most recent completed windows, newest first, and keeps other pages out", async () => {
    const p = await h.page("done"), other = await h.page("done-other");
    await h.db().query(`INSERT INTO maintenances (page_id,title,status,scheduled_start,scheduled_end)
      SELECT $1,'Window '||n,'completed',timestamptz '2026-01-01Z'+n*interval '1 day',timestamptz '2026-01-01Z'+n*interval '1 day'+interval '1 hour'
      FROM generate_series(1,55) n`, [p.id]);
    await h.db().query(`INSERT INTO maintenances (page_id,title,status,scheduled_start,scheduled_end)
      VALUES ($1,'Foreign window','completed','2026-06-01Z','2026-06-01T01:00Z')`, [other.id]);
    // Public history stops at the end of the current UTC month, and so does the list.
    await h.db().query(`INSERT INTO maintenances (page_id,title,status,scheduled_start,scheduled_end)
      VALUES ($1,'Next month','completed','2026-07-31T23:30Z','2026-08-01T00:00Z'),
        ($1,'This month','completed','2026-07-31T22:00Z','2026-07-31T23:00Z')`, [p.id]);
    const items = (await (await get("/done/api/v2/scheduled-maintenances.json", new Date("2026-07-01Z"))).json()).scheduled_maintenances;
    expect(items).toHaveLength(50);
    expect(items[0].name).toBe("This month");
    expect(items[1].name).toBe("Window 55");
    expect(items[49].name).toBe("Window 7");
    expect(JSON.stringify(items)).not.toContain("Next month");
    expect(JSON.stringify(items)).not.toContain("Foreign");
  });

});
