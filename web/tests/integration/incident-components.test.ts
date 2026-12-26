import { describe, it, expect } from "vitest";
import { enabled, harness, scalar } from "./support";
import { public_status } from "../../src/lib/server/public-status";
// status-page#32: one incident names several components and sets each one's
// status in the same write, as Statuspage's incident form does.
describe.skipIf(!enabled)("incident component statuses (status-page#32)", () => {
  const h = harness();
  const state = (id: string) =>
    h.db().query("SELECT status,status_override FROM components WHERE id=$1", [id]).then((r) => r.rows[0]);
  const links = (id: string) =>
    h
      .db()
      .query("SELECT component_id FROM incident_components WHERE incident_id=$1 ORDER BY component_id", [id])
      .then((r) => r.rows.map((x) => x.component_id).sort());
  async function setup() {
    const p = await h.page();
    const [a, b, c] = [await h.component(p.id, "API"), await h.component(p.id, "Web"), await h.component(p.id, "DB")];
    return { p, a, b, c };
  }

  it("creates an incident over several components and sets their statuses", async () => {
    const { p, a, b, c } = await setup();
    const r = await h.call(`/api/v1/pages/${p.id}/incidents`, "POST", {
      title: "Outage",
      body: "Investigating.",
      component_ids: [c],
      components: { [a]: "major_outage", [b.toUpperCase()]: "degraded" },
    });
    expect(r.status).toBe(201);
    const { id } = await r.json();
    expect(await links(id)).toEqual([a, b, c].sort());
    expect(await state(a)).toEqual({ status: "major_outage", status_override: "major_outage" });
    expect(await state(b)).toEqual({ status: "degraded", status_override: "degraded" });
    expect((await state(c)).status_override).toBeNull();
    expect(
      Number(await scalar(h.db(), "SELECT count(*) FROM audit_log WHERE action='set_status_override' AND entity_id = ANY($1::uuid[])", [[a, b]])),
    ).toBe(2);

    // An update moves statuses on, and a null hands a component back to its probes.
    const u = await h.call(`/api/v1/incidents/${id}/updates`, "POST", {
      status: "monitoring",
      body: "Fix deployed.",
      components: { [a]: null, [c]: "partial_outage" },
    });
    expect(u.status).toBe(201);
    expect((await state(a)).status_override).toBeNull();
    expect(await state(c)).toEqual({ status: "partial_outage", status_override: "partial_outage" });
    expect(await links(id)).toEqual([a, b, c].sort());

    // component_ids on an update replaces the set; names in `components` join it.
    await h.call(`/api/v1/incidents/${id}/updates`, "POST", {
      status: "resolved",
      body: "Resolved.",
      component_ids: [a],
      components: { [b]: "operational" },
    });
    expect(await links(id)).toEqual([a, b].sort());
    expect(
      await scalar(h.db(), "SELECT count(*)::int FROM audit_log WHERE entity_id=$1 AND action='set_components'", [id]),
    ).toBe(1);
  });

  it("lists each update's status changes as affected_components in the public API", async () => {
    const { p, a, b, c } = await setup();
    const { id } = await (
      await h.call(`/api/v1/pages/${p.id}/incidents`, "POST", {
        title: "Outage",
        body: "Investigating.",
        component_ids: [c],
        components: { [a]: "major_outage", [b]: "degraded" },
      })
    ).json();
    // Already degraded: no change to list.
    await h.call(`/api/v1/incidents/${id}/updates`, "POST", {
      status: "identified",
      body: "Found it.",
      components: { [b]: "degraded" },
    });
    await h.db().query("UPDATE components SET name='API (renamed)' WHERE id=$1", [a]);
    await h.call(`/api/v1/incidents/${id}/updates`, "POST", {
      status: "resolved",
      body: "Resolved.",
      components: { [a]: "operational" },
    });
    const json = await (
      await public_status(h.db(), new Request(`https://status.example/${p.slug}/api/v2/incidents.json`), {
        slug: p.slug,
        endpoint: "incidents.json",
      })
    ).json();
    const [resolved, identified, created] = json.incidents[0].incident_updates;
    // Listed in lock order, which is by component id.
    expect(created.affected_components).toEqual([
      { code: a, name: "API", old_status: "degraded_performance", new_status: "major_outage" },
      // unknown -> degraded: a change here, though Statuspage names both alike.
      { code: b, name: "Web", old_status: "degraded_performance", new_status: "degraded_performance" },
    ].sort((x, y) => x.code.localeCompare(y.code)));
    expect(identified.affected_components).toBeNull();
    expect(resolved.affected_components).toEqual([
      { code: a, name: "API (renamed)", old_status: "major_outage", new_status: "operational" },
    ]);
  });

  it("records raw statuses, skips writes that leave the status as it was, and shows them while unresolved", async () => {
    const { p, a, b } = await setup();
    // Already operational: an operational override changes nothing visitors see.
    await h.db().query("UPDATE components SET status='operational' WHERE id=$1", [b]);
    const { id } = await (
      await h.call(`/api/v1/pages/${p.id}/incidents`, "POST", {
        title: "Slow",
        body: "Investigating.",
        components: { [a]: "degraded", [b]: "operational" },
      })
    ).json();
    const raw = await h.db().query(
      `SELECT uc.component_id,uc.old_status,uc.new_status FROM incident_update_components uc
       JOIN incident_updates u ON u.id=uc.update_id WHERE u.incident_id=$1`,
      [id],
    );
    expect(raw.rows).toEqual([{ component_id: a, old_status: "unknown", new_status: "degraded" }]);
    const json = await (
      await public_status(h.db(), new Request(`https://status.example/${p.slug}/api/v2/incidents/unresolved.json`), {
        slug: p.slug,
        endpoint: "incidents/unresolved.json",
      })
    ).json();
    expect(json.incidents[0].incident_updates[0].affected_components).toEqual([
      { code: a, name: "API", old_status: "degraded_performance", new_status: "degraded_performance" },
    ]);
  });

  it("an update without component fields leaves components alone", async () => {
    const { p, a } = await setup();
    const { id } = await (
      await h.call(`/api/v1/pages/${p.id}/incidents`, "POST", { title: "T", body: "B", components: { [a]: "degraded" } })
    ).json();
    await h.call(`/api/v1/incidents/${id}/updates`, "POST", { status: "identified", body: "Found it." });
    expect(await links(id)).toEqual([a]);
    expect((await state(a)).status_override).toBe("degraded");
  });

  it("refuses bad statuses, foreign components and malformed maps without writing anything", async () => {
    const { p, a } = await setup();
    const other = await h.page();
    const foreign = await h.component(other.id, "Elsewhere");
    const count = () => scalar(h.db(), "SELECT count(*)::int FROM incidents WHERE page_id=$1", [p.id]);
    const create = (components: unknown) =>
      h.call(`/api/v1/pages/${p.id}/incidents`, "POST", { title: "T", body: "B", components });
    expect((await create({ [a]: "on_fire" })).status).toBe(400);
    expect((await create({ [foreign]: "degraded" })).status).toBe(404);
    expect((await create([a])).status).toBe(422);
    expect((await create({ "not-a-uuid": "degraded" })).status).toBe(422);
    expect((await create({ [a]: 3 })).status).toBe(422);
    expect((await create({ [a]: "on_fire", [a.toUpperCase()]: "degraded" })).status).toBe(400);
    expect((await create({ [a]: "degraded", [a.toUpperCase()]: "degraded" })).status).toBe(400);
    expect(await count()).toBe(0);
    expect((await state(a)).status_override).toBeNull();
    const { id } = await (await create({})).json();
    expect(
      (await h.call(`/api/v1/incidents/${id}/updates`, "POST", { status: "identified", body: "x", components: { [foreign]: "degraded" } })).status,
    ).toBe(404);
    expect(await scalar(h.db(), "SELECT count(*)::int FROM incident_updates WHERE incident_id=$1", [id])).toBe(1);
  });
  it("setting a status does not wait on another write that is linking the same component", async () => {
    const { p, a } = await setup();
    const { id } = await (await h.call(`/api/v1/pages/${p.id}/incidents`, "POST", { title: "T", body: "B" })).json();
    const held = await h.db().connect();
    try {
      await held.query("BEGIN");
      // A concurrent link insert holds KEY SHARE on the component until commit.
      await held.query("INSERT INTO incident_components(page_id,incident_id,component_id) VALUES($1,$2,$3)", [p.id, id, a]);
      const r = await Promise.race([
        h.call(`/api/v1/pages/${p.id}/incidents`, "POST", { title: "T2", body: "B", components: { [a]: "degraded" } }),
        new Promise<"blocked">((r) => setTimeout(() => r("blocked"), 3000)),
      ]);
      expect(r === "blocked" ? r : r.status).toBe(201);
    } finally {
      await held.query("ROLLBACK");
      held.release();
    }
  });

  // A component deleted while the incident is being created is reported
  // missing (404), not a foreign-key failure (500). The create must wait in
  // component_set's KEY SHARE lock, before it writes anything.
  for (const field of ["component_ids", "components"] as const)
    it(`waits for a concurrent component delete named in ${field}`, async () => {
      const { p, a, b } = await setup();
      const other = await h.db().connect();
      let create: Promise<Response> | undefined;
      let open = false;
      try {
        await other.query("BEGIN");
        open = true;
        await other.query("DELETE FROM components WHERE id=$1", [b]);
        create = h.call(`/api/v1/pages/${p.id}/incidents`, "POST", {
          title: "Outage",
          body: "Investigating.",
          ...(field === "component_ids" ? { component_ids: [a, b] } : { components: { [a]: "degraded", [b]: "degraded" } }),
        });
        await expect
          .poll(() =>
            scalar(
              h.db(),
              `SELECT count(*)::int FROM pg_stat_activity WHERE wait_event_type='Lock'
                 AND datname=current_database() AND query LIKE '%FOR KEY SHARE'`,
            ),
          )
          .toBe(1);
        await other.query("COMMIT");
        open = false;
        expect((await create).status).toBe(404);
      } finally {
        if (open) await other.query("ROLLBACK");
        other.release();
        await create?.catch(() => undefined);
      }
      expect(await scalar(h.db(), "SELECT count(*)::int FROM incidents WHERE page_id=$1", [p.id])).toBe(0);
    });
});
