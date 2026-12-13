import { describe, it, expect } from "vitest";
import { enabled, harness } from "./support";

describe.skipIf(!enabled)(
  "incident templates (status-page#32) — PostgreSQL 16",
  () => {
    const h = harness();

    async function setup() {
      const page = await h.page();
      const api = await h.component(page.id, "API");
      const web = await h.component(page.id, "Web");
      const base = `/api/v1/pages/${page.id}/incident-templates`;
      return { page, api, web, base };
    }

    it("creates, lists, reads, updates and deletes a template, each in the activity log", async () => {
      const { page, api, web, base } = await setup();
      const created = await h.call(base, "POST", {
        name: " Database failover ",
        title: "Database failover",
        body: "We are failing over the primary database.",
        impact: "major",
        component_ids: [web],
        components: { [api]: "partial_outage" },
      });
      expect(created.status).toBe(201);
      expect(created.headers.get("cache-control")).toBe("private, no-store");
      const t = await created.json();
      expect(t).toMatchObject({
        page_id: page.id,
        name: "Database failover",
        status: "investigating",
        impact: "major",
        component_ids: [web],
        components: { [api]: "partial_outage" },
      });
      expect(await (await h.call(base)).json()).toEqual([t]);
      expect(await (await h.call(`/api/v1/incident-templates/${t.id}`)).json()).toEqual(t);

      // A link that stays is left in place, not deleted and re-inserted.
      const ctid = async () =>
        (await h.db().query("SELECT ctid::text FROM incident_template_components WHERE component_id=$1", [web])).rows[0]
          ?.ctid;
      const webRow = await ctid();
      const nulls = await (
        await h.call(`/api/v1/incident-templates/${t.id}`, "PATCH", { component_ids: [web], components: null })
      ).json();
      expect(nulls).toMatchObject({ component_ids: [web], components: {} });
      expect(await ctid()).toBe(webRow);
      // null is "not sent": both sets stay.
      expect(
        await (await h.call(`/api/v1/incident-templates/${t.id}`, "PATCH", { component_ids: null, components: null })).json(),
      ).toMatchObject({ component_ids: [web] });
      const patched = await (
        await h.call(`/api/v1/incident-templates/${t.id}`, "PATCH", { status: "identified", components: {} })
      ).json();
      expect(patched).toMatchObject({ name: "Database failover", status: "identified", component_ids: [], components: {} });
      const kept = await (await h.call(`/api/v1/incident-templates/${t.id}`, "PATCH", { title: "Failover" })).json();
      expect(kept).toMatchObject({ title: "Failover", status: "identified", component_ids: [] });

      expect((await h.call(`/api/v1/incident-templates/${t.id}`, "DELETE")).status).toBe(204);
      expect((await h.call(`/api/v1/incident-templates/${t.id}`)).status).toBe(404);
      const log = (
        await h
          .db()
          .query(
            "SELECT action,entity_id,actor,before,after FROM audit_log WHERE entity_type='incident_template' ORDER BY created_at,id",
          )
      ).rows;
      expect(log.map((l) => l.action)).toEqual(["create", "update", "update", "update", "update", "delete"]);
      for (const l of log) expect(l).toMatchObject({ entity_id: t.id, actor: "token:service" });
      expect(log[0]).toMatchObject({
        before: null,
        after: { name: "Database failover", impact: "major", component_ids: [web], components: { [api]: "partial_outage" } },
      });
      expect(log[1].before).toMatchObject({ component_ids: [web], components: { [api]: "partial_outage" } });
      expect(log[1].after).toMatchObject({ component_ids: [web], components: {} });
      expect(log[4].before).toMatchObject({ title: "Database failover", status: "identified" });
      expect(log[4].after).toMatchObject({ title: "Failover", status: "identified" });
      expect(log[5]).toMatchObject({ before: { title: "Failover" }, after: null });
    });

    it("creates an incident from a template, with request fields taking precedence", async () => {
      const { page, api, web, base } = await setup();
      const t = await (
        await h.call(base, "POST", {
          name: "Outage",
          title: "API outage",
          body: "Requests are failing.",
          status: "identified",
          impact: "critical",
          component_ids: [web],
          components: { [api]: "major_outage" },
        })
      ).json();
      const incidents = `/api/v1/pages/${page.id}/incidents`;
      const from = await h.call(incidents, "POST", { template_id: t.id });
      expect(from.status).toBe(201);
      const incident = (await from.json()).id;
      const row = (
        await h.db().query(
          `SELECT i.title,i.status,i.impact,u.body,
             ARRAY(SELECT component_id::text FROM incident_components WHERE incident_id=i.id ORDER BY 1) AS links
           FROM incidents i JOIN incident_updates u ON u.incident_id=i.id WHERE i.id=$1`,
          [incident],
        )
      ).rows[0];
      expect(row).toEqual({
        title: "API outage",
        status: "identified",
        impact: "critical",
        body: "Requests are failing.",
        links: [api, web].sort(),
      });
      expect(
        (await h.db().query("SELECT status_override FROM components WHERE id=$1", [api])).rows[0].status_override,
      ).toBe("major_outage");

      // null counts as not sent: the template fills it.
      const nulled = await (await h.call(incidents, "POST", { template_id: t.id, title: null, components: null })).json();
      expect(
        (await h.db().query("SELECT title, (SELECT count(*)::int FROM incident_components WHERE incident_id=$1) AS n FROM incidents WHERE id=$1", [nulled.id]))
          .rows[0],
      ).toEqual({ title: "API outage", n: 2 });

      // The request's own fields and components win; the rest come from the template.
      const own = await (
        await h.call(incidents, "POST", { template_id: t.id, title: "Only the website", impact: "minor", component_ids: [web] })
      ).json();
      const second = (
        await h.db().query(
          `SELECT i.title,i.impact,ARRAY(SELECT component_id::text FROM incident_components WHERE incident_id=i.id) AS links
           FROM incidents i WHERE i.id=$1`,
          [own.id],
        )
      ).rows[0];
      expect(second).toEqual({ title: "Only the website", impact: "minor", links: [web] });
    });

    it("refuses invalid templates, foreign components, duplicate names and other pages' templates", async () => {
      const { page, api, base } = await setup();
      const other = await h.page();
      const foreign = await h.component(other.id, "Foreign");
      const good = { name: "N", title: "T", body: "B" };
      for (const bad of [
        { ...good, name: "" },
        { ...good, title: " " },
        { ...good, body: "x".repeat(16001) },
        { title: "T", body: "B" },
        { ...good, status: "down" },
        { ...good, impact: "huge" },
        { ...good, component_ids: ["nope"] },
        { ...good, components: { [api]: "unknown" } },
        { ...good, components: [api] },
      ])
        expect((await h.call(base, "POST", bad)).status, JSON.stringify(bad)).toBe(400);
      expect((await h.call(base, "POST", { ...good, component_ids: [foreign] })).status).toBe(404);
      const t = await (await h.call(base, "POST", good)).json();
      expect((await h.call(base, "POST", { ...good })).status).toBe(409);
      const second = await (await h.call(base, "POST", { ...good, name: "M" })).json();
      expect((await h.call(`/api/v1/incident-templates/${second.id}`, "PATCH", { name: "N" })).status).toBe(409);

      const otherIncidents = `/api/v1/pages/${other.id}/incidents`;
      expect((await h.call(otherIncidents, "POST", { template_id: t.id })).status).toBe(404);
      expect((await h.call(otherIncidents, "POST", { template_id: "x" })).status).toBe(422);
      expect((await h.call(`/api/v1/pages/${page.id}/incidents`, "POST", { title: "T" })).status).toBe(422);
      expect((await h.call(`/api/v1/incident-templates/${t.id}`, "POST", {})).status).toBe(405);
      expect(
        (await h.call(base, "GET", undefined, { authorization: "Bearer wrong" })).status,
      ).toBe(401);
      expect((await h.call(`/api/v1/pages/00000000-0000-0000-0000-000000000999/incident-templates`)).status).toBe(404);
    });

    it("waits for a concurrent component delete and reports the component missing", async () => {
      const { api, web, base } = await setup();
      const t = await (
        await h.call(base, "POST", { name: "N", title: "T", body: "B", component_ids: [api, web] })
      ).json();
      const other = await h.db().connect();
      try {
        await other.query("BEGIN");
        await other.query("DELETE FROM components WHERE id=$1", [web]);
        const patch = h.call(`/api/v1/incident-templates/${t.id}`, "PATCH", { component_ids: [api, web], title: "X" });
        // The PATCH is blocked on the deleted component's lock.
        await expect.poll(async () =>
          (await h.db().query(
            "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type='Lock' AND datname=current_database()",
          )).rows[0].n,
        ).toBe(1);
        await other.query("COMMIT");
        const res = await patch;
        expect(res.status).toBe(404);
      } finally {
        other.release();
      }
      expect(await (await h.call(`/api/v1/incident-templates/${t.id}`)).json()).toMatchObject({
        title: "T",
        component_ids: [api],
      });
    });

    it("drops a deleted component from templates instead of blocking the delete", async () => {
      const { api, web, base } = await setup();
      const t = await (
        await h.call(base, "POST", { name: "N", title: "T", body: "B", component_ids: [api, web] })
      ).json();
      expect((await h.call(`/api/v1/components/${api}`, "DELETE")).status).toBe(204);
      expect((await (await h.call(`/api/v1/incident-templates/${t.id}`)).json()).component_ids).toEqual([web]);
    });
  },
);
