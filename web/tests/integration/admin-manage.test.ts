import { describe, it, expect, vi } from "vitest";
import { enabled, harness, scalar } from "./support";
import { frames_for } from "../../src/lib/server/contract";
import { addPreference, validatePreference } from "@status-page/core/subscriptions";
// status-page#32: the admin REST API edits a page and its components after
// they are created (Statuspage's PATCH page and PATCH component).
describe.skipIf(!enabled)("page and component edits (status-page#32)", () => {
  const h = harness();
  const audit = (id: string) =>
    h
      .db()
      .query("SELECT action,before,after FROM audit_log WHERE entity_id=$1 AND action='update' ORDER BY created_at", [id])
      .then((r) => r.rows);
  async function setup() {
    const page = await (await h.call("/api/v1/pages", "POST", { slug: `m-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, name: "Old" })).json();
    const component = await (
      await h.call(`/api/v1/pages/${page.id}/components`, "POST", { name: "API", description: "d", group: "Core" })
    ).json();
    return { page: page.id as string, component: component.id as string };
  }

/** Waits until a query is blocked by the lock that conn holds (reliable-tests rule 2). */
async function blockedBy(db: Parameters<typeof scalar>[0], conn: { query(sql: string): Promise<{ rows: { pid: number }[] }> }) {
  const holder = (await conn.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
  await vi.waitFor(
    async () =>
      expect(
        await scalar(db, "SELECT count(*)::int FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [holder]),
      ).toBeGreaterThanOrEqual(1),
    { timeout: 10_000, interval: 20 },
  );
}

  it("renames a page, audits it, and a no-op writes nothing", async () => {
    const { page } = await setup();
    const r = await h.call(`/api/v1/pages/${page}`, "PATCH", { name: "  New   name " });
    expect(r.status).toBe(200);
    expect((await r.json()).name).toBe("New name");
    expect((await h.call(`/api/v1/pages/${page}`, "PATCH", { name: "New name" })).status).toBe(200);
    expect((await h.call(`/api/v1/pages/${page}`, "PATCH", {})).status).toBe(200);
    expect(await audit(page)).toEqual([
      { action: "update", before: { name: "Old" }, after: { name: "New name" } },
    ]);
  });

  it("edits a component's name, description, group and position; null clears", async () => {
    const { page, component } = await setup();
    const r = await h.call(`/api/v1/components/${component}`, "PATCH", {
      name: "Public API",
      description: "  REST and GraphQL ",
      group: "Edge",
      position: 3,
    });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({
      id: component,
      name: "Public API",
      description: "REST and GraphQL",
      group: "Edge",
      position: 3,
    });
    const detail = await (await h.call(`/api/v1/pages/${page}`)).json();
    expect(detail.components.find((c: { id: string }) => c.id === component)).toMatchObject({
      name: "Public API",
      group: "Edge",
    });
    const cleared = await (
      await h.call(`/api/v1/components/${component}`, "PATCH", { group: null, description: null })
    ).json();
    expect(cleared).toMatchObject({ group: null, description: null, name: "Public API" });
    const rows = await audit(component);
    expect(rows).toHaveLength(2);
    expect(rows[0].before).toEqual({ name: "API", description: "d", group: "Core", position: 0 });
    // Unchanged fields write nothing.
    await h.call(`/api/v1/components/${component}`, "PATCH", { name: "Public API" });
    expect(await audit(component)).toHaveLength(2);
  });

  it("refuses bad values, unknown ids, wrong methods and no admin", async () => {
    const { page, component } = await setup();
    for (const body of [
      { name: "   " },
      { name: "x".repeat(256) },
      { group: "" },
      { position: -1 },
      { description: "x".repeat(2001) },
      { name: "A\u0000B" },
      { description: "A\u0000B" },
      { group: "A\u0000B" },
      { name: "lone \ud800" },
    ])
      expect((await h.call(`/api/v1/components/${component}`, "PATCH", body)).status).toBe(400);
    for (const body of [{ name: 7 }, { position: 1.5 }, { group: [] }])
      expect((await h.call(`/api/v1/components/${component}`, "PATCH", body)).status).toBe(422);
    expect((await h.call(`/api/v1/pages/${page}`, "PATCH", { name: "" })).status).toBe(400);
    expect((await h.call(`/api/v1/pages/${page}`, "PATCH", { name: null })).status).toBe(400);
    expect((await h.call(`/api/v1/pages/${page}`, "PATCH", { name: "A\u0000B" })).status).toBe(400);
    const missing = "00000000-0000-4000-8000-000000000000";
    expect((await h.call(`/api/v1/components/${missing}`, "PATCH", { name: "x" })).status).toBe(404);
    expect((await h.call(`/api/v1/pages/${missing}`, "PATCH", { name: "x" })).status).toBe(404);
    const wrong = await h.call(`/api/v1/components/${component}`, "PUT");
    expect(wrong.status).toBe(405);
    expect(wrong.headers.get("allow")).toBe("PATCH,DELETE");
    expect(
      (await h.call(`/api/v1/components/${component}`, "PATCH", { name: "x" }, { authorization: "Bearer wrong" })).status,
    ).toBe(401);
  });
  it("a position-only edit keeps a group set by a concurrent move", async () => {
    const { page, component } = await setup();
    const held = await h.db().connect();
    try {
      await held.query("BEGIN");
      const g = await held.query(
        "INSERT INTO component_groups(page_id,name) VALUES($1,'Moved') RETURNING id",
        [page],
      );
      await held.query("UPDATE components SET group_id=$2 WHERE id=$1", [component, g.rows[0].id]);
      const pending = h.call(`/api/v1/components/${component}`, "PATCH", { position: 9 });
      await blockedBy(h.db(), held);
      await held.query("COMMIT");
      const r = await pending;
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ group: "Moved", position: 9 });
    } finally {
      held.release();
    }
    expect(
      await scalar(
        h.db(),
        "SELECT g.name FROM components c JOIN component_groups g ON g.id=c.group_id WHERE c.id=$1",
        [component],
      ),
    ).toBe("Moved");
  });

  it("an exact group name selects that group; descriptions count characters", async () => {
    const { page } = await setup();
    const first = await (
      await h.call(`/api/v1/pages/${page}/components`, "POST", { name: "A", group: "Core  Services" })
    ).json();
    const second = await (
      await h.call(`/api/v1/pages/${page}/components`, "POST", { name: "B" })
    ).json();
    const r = await h.call(`/api/v1/components/${second.id}`, "PATCH", {
      group: "Core  Services",
      description: "😀".repeat(2000),
    });
    expect(r.status).toBe(200);
    const group = (id: string) => scalar(h.db(), "SELECT group_id FROM components WHERE id=$1", [id]);
    expect(await group(second.id)).toBe(await group(first.id));
  });

  it("a rename or a move makes open pages reload; a description edit updates in place", async () => {
    const { page, component } = await setup();
    const slug = await scalar(h.db(), "SELECT slug FROM pages WHERE id=$1", [page]);
    const ev = (kind: string, id: string, op = "update") => frames_for(h.db(), { page_id: page, id, kind, op, slug });
    expect((await ev("page", page)).map((f) => f.event)).toEqual(["resync"]);
    expect((await ev("component", component, "layout")).map((f) => f.event)).toEqual(["resync"]);
    expect((await ev("component", component)).map((f) => f.event)).not.toContain("resync");
    const notes: string[] = [];
    const listener = await h.db().connect();
    try {
      listener.on("notification", (n) => {
        const e = JSON.parse(n.payload!);
        if (e.id === component) notes.push(e.op);
      });
      await listener.query("LISTEN page_events");
      await h.call(`/api/v1/components/${component}`, "PATCH", { description: "new" });
      await h.call(`/api/v1/components/${component}`, "PATCH", { position: 4 });
      await vi.waitFor(() => expect(notes).toEqual(["update", "layout"]), { timeout: 5_000 });
    } finally {
      await listener.query("UNLISTEN page_events");
      listener.release();
    }
    expect(notes).toEqual(["update", "layout"]);
  });

  it("deletes a component without history, audits it and makes open pages reload", async () => {
    const { page, component } = await setup();
    const source = await h.call(`/api/v1/components/${component}/sources`, "POST", { kind: "http", config: { url: "https://example.test/" } });
    expect(source.status).toBe(201);
    expect(await scalar(h.db(), "SELECT count(*)::int FROM status_sources WHERE component_id=$1", [component])).toBe(1);
    const notes: string[] = [];
    const listener = await h.db().connect();
    try {
      listener.on("notification", (n) => {
        const e = JSON.parse(n.payload!);
        if (e.id === component) notes.push(`${e.page_id}/${e.kind}/${e.op}`);
      });
      await listener.query("LISTEN page_events");
      const r = await h.call(`/api/v1/components/${component}`, "DELETE");
      expect(r.status).toBe(204);
      await vi.waitFor(() => expect(notes).toEqual([`${page}/component/layout`]), { timeout: 5_000 });
    } finally {
      await listener.query("UNLISTEN page_events");
      listener.release();
    }
    expect(notes).toEqual([`${page}/component/layout`]);
    expect(await scalar(h.db(), "SELECT count(*)::int FROM components WHERE id=$1", [component])).toBe(0);
    expect(await scalar(h.db(), "SELECT count(*)::int FROM status_sources WHERE component_id=$1", [component])).toBe(0);
    const detail = await (await h.call(`/api/v1/pages/${page}`)).json();
    expect(detail.components.some((c: { id: string }) => c.id === component)).toBe(false);
    const rows = (
      await h.db().query("SELECT action,before,after FROM audit_log WHERE entity_id=$1 AND action='delete'", [component])
    ).rows;
    expect(rows).toEqual([{ action: "delete", before: expect.objectContaining({ name: "API", description: "d", position: 0 }), after: null }]);
    expect((await h.call(`/api/v1/components/${component}`, "DELETE")).status).toBe(404);
  });

  it("refuses to delete a component that has history or subscribers, and keeps it", async () => {
    const holders: [string, (page: string, component: string) => Promise<unknown>][] = [
      ["uptime history", (p, c) => h.db().query(
        `INSERT INTO component_observation_days(component_id,page_id,day,checks,operational_checks,worst_status,first_observed_at,last_observed_at,observed_seconds,major_seconds)
         VALUES($1,$2,'2026-11-01',1,1,'operational','2026-11-01T00:00:00Z','2026-11-01T00:01:00Z',60,0)`, [c, p])],
      ["check history", async (p, c) => {
        const src = await (await h.call(`/api/v1/components/${c}/sources`, "POST", { kind: "http", config: { url: "https://example.test/" } })).json();
        await h.db().query("INSERT INTO component_checks_history(source_id,component_id,page_id,status) VALUES($1,$2,$3,'operational')", [src.id, c, p]);
      }],
      ["incidents", (p, c) => h.call(`/api/v1/pages/${p}/incidents`, "POST", { title: "Down", body: "b", component_ids: [c] })],
      ["maintenance", (p, c) => h.call(`/api/v1/pages/${p}/maintenances`, "POST", {
        title: "Upgrade", scheduled_start: "2027-01-01T00:00:00Z", scheduled_end: "2027-01-01T01:00:00Z", component_ids: [c],
      })],
      ["subscriptions", async (p, c) => {
        const s = await h.db().query("INSERT INTO subscribers(page_id,email) VALUES($1,'sub@example.test') RETURNING id", [p]);
        await h.db().query("INSERT INTO subscriptions(page_id,subscriber_id,component_id) VALUES($1,$2,$3)", [p, s.rows[0].id, c]);
      }],
      ["subscriptions", (p, c) => h.db().query(
        "INSERT INTO subscribers(page_id,email,pending_subscription,confirm_issued_at) VALUES($1,'pending@example.test',$2,now())",
        [p, { type: "components", component_ids: [c] }],
      )],
    ];
    for (const [kind, hold] of holders) {
      const { page, component } = await setup();
      await hold(page, component);
      const r = await h.call(`/api/v1/components/${component}`, "DELETE");
      expect(r.status, kind).toBe(409);
      const msg = await r.text();
      expect(msg, kind).toContain("component_has_history:");
      expect(msg, kind).toContain(kind);
      expect(await scalar(h.db(), "SELECT count(*)::int FROM components WHERE id=$1", [component]), kind).toBe(1);
    }
  });

  it("confirming a request for a component deleted since skips that component", async () => {
    const { page, component } = await setup();
    const s = await h.db().query("INSERT INTO subscribers(page_id,email) VALUES($1,'late@example.test') RETURNING id", [page]);
    const gone = "00000000-0000-4000-8000-0000000000aa";
    await addPreference(h.db(), page, s.rows[0].id, { type: "components", component_ids: [component, gone] });
    expect(
      (await h.db().query("SELECT component_id FROM subscriptions WHERE subscriber_id=$1", [s.rows[0].id])).rows,
    ).toEqual([{ component_id: component }]);
  });

  it("a probe finishing during a delete records its result and the delete is refused", async () => {
    const { page, component } = await setup();
    const src = await (await h.call(`/api/v1/components/${component}/sources`, "POST", { kind: "http", config: { url: "https://example.test/" } })).json();
    const check = await h.db().query(
      "INSERT INTO component_checks(source_id,component_id,page_id,claimed_at) VALUES($1,$2,$3,now()) RETURNING id",
      [src.id, component, page],
    );
    const probe = await h.db().connect();
    try {
      await probe.query("BEGIN");
      await probe.query("DELETE FROM component_checks WHERE id=$1", [check.rows[0].id]);
      const pending = h.call(`/api/v1/components/${component}`, "DELETE");
      await blockedBy(h.db(), probe);
      await probe.query(
        "INSERT INTO component_checks_history(source_id,component_id,page_id,status) VALUES($1,$2,$3,'operational')",
        [src.id, component, page],
      );
      await probe.query("COMMIT");
      const r = await pending;
      expect(r.status).toBe(409);
    } finally {
      probe.release();
    }
    expect(await scalar(h.db(), "SELECT count(*)::int FROM component_checks_history WHERE component_id=$1", [component])).toBe(1);
  });

  it("a subscription request past its 72-hour confirm window does not block a delete", async () => {
    const { page, component } = await setup();
    await h.db().query(
      "INSERT INTO subscribers(page_id,email,pending_subscription,confirm_issued_at) VALUES($1,'old@example.test',$2,now()-interval '73 hours')",
      [page, { type: "components", component_ids: [component] }],
    );
    expect((await h.call(`/api/v1/components/${component}`, "DELETE")).status).toBe(204);
  });

  it("a delete waits for a scheduler tick and for a subscription request in flight", async () => {
    const settled = async (p: Promise<Response>) =>
      Promise.race([p.then(() => true), new Promise((r) => setTimeout(() => r(false), 300))]);
    {
      const { component } = await setup();
      const tick = await h.db().connect();
      try {
        await tick.query("BEGIN");
        await tick.query("SELECT pg_advisory_xact_lock(8421001)");
        const pending = h.call(`/api/v1/components/${component}`, "DELETE");
        expect(await settled(pending)).toBe(false);
        await tick.query("COMMIT");
        expect((await pending).status).toBe(204);
      } finally {
        tick.release();
      }
    }
    {
      const { page, component } = await setup();
      const request = await h.db().connect();
      try {
        await request.query("BEGIN");
        const pref = await validatePreference(request, page, { type: "components", component_ids: [component] });
        const pending = h.call(`/api/v1/components/${component}`, "DELETE");
        expect(await settled(pending)).toBe(false);
        await request.query(
          "INSERT INTO subscribers(page_id,email,pending_subscription,confirm_issued_at) VALUES($1,'racer@example.test',$2,now())",
          [page, pref],
        );
        await request.query("COMMIT");
        expect((await pending).status).toBe(409);
      } finally {
        request.release();
      }
    }
  });
});
