import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { enabled, harness, scalar } from "./support";
import { page_series } from "@status-page/core/daily";
import { scheduled_maintenances_at } from "../../src/lib/server/contract";
describe.skipIf(!enabled)(
  "api/tests/incidents.rs, maintenances.rs, recurring_maintenance.rs — PostgreSQL 16",
  () => {
    const h = harness();
    it("open and resolve update the live active list, preserving resolution on repeated notes and clearing on reopen", async () => {
      const p = await h.page(),
        c = await h.component(p.id);
      const r = await h.call(`/api/v1/pages/${p.id}/incidents`, "POST", {
        title: "Outage",
        body: "Investigating",
        component_id: c,
      });
      expect(r.status).toBe(201);
      const { id } = await r.json();
      const active = (await h.view(p.slug)).active;
      expect(active).toHaveLength(1);
      expect(active[0]).toMatchObject({
        id,
        affects: "API",
        impact: "minor",
        updates: [{ state: "Investigating", body: "Investigating" }],
      });
      expect(
        (
          await h.call(`/api/v1/incidents/${id}/updates`, "POST", {
            status: "resolved",
            body: "Fixed",
          })
        ).status,
      ).toBe(201);
      const at = await scalar(
        h.db(),
        "SELECT resolved_at::text FROM incidents WHERE id=$1",
        [id],
      );
      expect(at).not.toBeNull();
      expect((await h.view(p.slug)).active).toEqual([]);
      expect((await h.view(p.slug)).past[0].open).toBe(false);
      await h.call(`/api/v1/incidents/${id}/updates`, "POST", {
        status: "resolved",
        body: "Postmortem",
      });
      expect(
        await scalar(
          h.db(),
          "SELECT resolved_at::text FROM incidents WHERE id=$1",
          [id],
        ),
      ).toBe(at);
      await h.call(`/api/v1/incidents/${id}/updates`, "POST", {
        status: "monitoring",
        body: "Reopened",
      });
      expect(
        await scalar(h.db(), "SELECT resolved_at FROM incidents WHERE id=$1", [
          id,
        ]),
      ).toBeNull();
      expect((await h.view(p.slug)).active).toHaveLength(1);
      expect(
        Number(
          await scalar(
            h.db(),
            "SELECT count(*) FROM audit_log WHERE entity_id=$1",
            [id],
          ),
        ),
      ).toBe(4);
    });
    it("direct resolved creation stamps resolved_at and a foreign or missing component rejects everything", async () => {
      const a = await h.page("a"),
        b = await h.page("b"),
        c = await h.component(b.id);
      for (const component_id of [c, randomUUID()])
        expect(
          (
            await h.call(`/api/v1/pages/${a.id}/incidents`, "POST", {
              title: "Bad",
              body: "No",
              component_id,
            })
          ).status,
        ).toBe(404);
      expect(
        Number(await scalar(h.db(), "SELECT count(*) FROM incidents")),
      ).toBe(0);
      expect(
        Number(await scalar(h.db(), "SELECT count(*) FROM audit_log")),
      ).toBe(0);
      const r = await h.call(`/api/v1/pages/${a.id}/incidents`, "POST", {
          title: "History",
          body: "Recovered",
          status: "resolved",
        }),
        id = (await r.json()).id;
      expect(
        await scalar(h.db(), "SELECT resolved_at FROM incidents WHERE id=$1", [
          id,
        ]),
      ).not.toBeNull();
    });
    it("incident components round trip as a sorted, deduplicated same-page set with before/after audit", async () => {
      const p = await h.page(),
        a = await h.component(p.id, "A"),
        b = await h.component(p.id, "B"),
        foreign = await h.page("foreign"),
        fc = await h.component(foreign.id);
      const r = await h.call(`/api/v1/pages/${p.id}/incidents`, "POST", {
          title: "Both",
          body: "Testing",
          component_id: a,
          component_ids: [b, a, b],
        }),
        id = (await r.json()).id;
      const detail = await (await h.call(`/api/v1/pages/${p.id}`)).json();
      expect(detail.incidents[0].component_ids).toEqual([a, b].sort());
      expect((await h.view(p.slug)).active[0].affects).toBe("A, B");
      expect(
        (
          await h.call(`/api/v1/incidents/${id}/components`, "PUT", {
            component_ids: [a, fc],
          })
        ).status,
      ).toBe(404);
      const replaced = await h.call(
        `/api/v1/incidents/${id}/components`,
        "PUT",
        { component_ids: [] },
      );
      expect(await replaced.json()).toEqual({ id, component_ids: [] });
      const audit = (
        await h
          .db()
          .query(
            "SELECT before,after FROM audit_log WHERE entity_id=$1 AND action='set_components'",
            [id],
          )
      ).rows[0];
      expect(audit).toEqual({
        before: { component_ids: [a, b].sort() },
        after: { component_ids: [] },
      });
      // No linked component means the scope is unknown, not "multiple":
      // the page omits the line (status-page#31 note 74445).
      expect((await h.view(p.slug)).active[0].affects).toBeNull();
    });
    const window = {
      title: "Database work",
      body: "Migration",
      scheduled_start: "2026-10-25T10:00:00Z",
      scheduled_end: "2026-10-25T11:00:00Z",
      // Moved by hand through every status, long after the window.
      auto_complete: false,
    };
    it("maintenance lifecycle persists, renders status independent of clock, audits and cancels", async () => {
      const p = await h.page(),
        c = await h.component(p.id);
      const r = await h.call(`/api/v1/pages/${p.id}/maintenances`, "POST", {
        ...window,
        component_ids: [c],
      });
      expect(r.status).toBe(201);
      const { id } = await r.json();
      const before = await scheduled_maintenances_at(
        h.db(),
        p.id,
        new Date("2026-10-25T10:30:00Z"),
      );
      expect(before[0]).toMatchObject({
        id,
        status: "scheduled",
        status_label: "Scheduled",
        components: ["API"],
      });
      for (const status of ["in_progress", "verifying", "completed"]) {
        expect(
          (
            await h.call(`/api/v1/maintenances/${id}`, "PATCH", {
              ...window,
              status,
            })
          ).status,
        ).toBe(200);
        const rows = await scheduled_maintenances_at(
          h.db(),
          p.id,
          new Date("2026-10-26T12:00:00Z"),
        );
        expect(rows.length).toBe(status === "completed" ? 0 : 1);
        if (rows.length) expect(rows[0].status).toBe(status);
      }
      const detail = await (await h.call(`/api/v1/pages/${p.id}`)).json();
      expect(detail.maintenances[0]).toMatchObject({
        ...window,
        id,
        status: "completed",
        component_ids: [c],
        rrule: null,
        recurrence: null,
        occurrences_recorded: 0,
      });
      expect(
        (await h.call(`/api/v1/maintenances/${id}`, "DELETE")).status,
      ).toBe(204);
      expect(
        Number(await scalar(h.db(), "SELECT count(*) FROM maintenances")),
      ).toBe(0);
      expect(
        Number(
          await scalar(
            h.db(),
            "SELECT count(*) FROM audit_log WHERE entity_id=$1",
            [id],
          ),
        ),
      ).toBe(5);
    });
    it("maintenance rejects invalid, unauthorized and unknown page paths without side effects", async () => {
      const p = await h.page();
      for (const b of [
        { ...window, title: " " },
        { ...window, scheduled_start: "bad" },
        { ...window, scheduled_end: window.scheduled_start },
        { ...window, status: "bad" },
        { ...window, status: "completed" },
      ])
        expect(
          (await h.call(`/api/v1/pages/${p.id}/maintenances`, "POST", b))
            .status,
        ).toBe(400);
      expect(
        (await h.call(`/api/v1/pages/${p.id}/maintenances`, "POST", window, {}))
          .status,
      ).toBe(401);
      expect(
        (
          await h.call(
            `/api/v1/pages/${randomUUID()}/maintenances`,
            "POST",
            window,
          )
        ).status,
      ).toBe(404);
      expect(
        Number(await scalar(h.db(), "SELECT count(*) FROM maintenances")),
      ).toBe(0);
    });
    it("series validates, canonicalizes, audits, ends and cannot delete recorded history", async () => {
      const p = await h.page();
      for (const [rrule, code] of [
        ["", "rrule_empty"],
        ["FREQ=MONTHLY", "rrule_unsupported_freq"],
        ["FREQ=WEEKLY", "rrule_weekly_needs_byday"],
        ["FREQ=DAILY;INTERVAL=0", "rrule_bad_interval"],
      ]) {
        const r = await h.call(`/api/v1/pages/${p.id}/maintenances`, "POST", {
          ...window,
          rrule,
        });
        expect(r.status).toBe(400);
        expect(await r.text()).toContain(code);
      }
      const r = await h.call(`/api/v1/pages/${p.id}/maintenances`, "POST", {
          ...window,
          rrule: "INTERVAL=1;FREQ=DAILY",
        }),
        id = (await r.json()).id;
      expect(
        await scalar(h.db(), "SELECT rrule FROM maintenances WHERE id=$1", [
          id,
        ]),
      ).toBe("FREQ=DAILY");
      expect(
        (
          await h.call(`/api/v1/maintenances/${id}`, "PATCH", {
            ...window,
            status: "in_progress",
          })
        ).status,
      ).toBe(400);
      await h
        .db()
        .query(
          "INSERT INTO maintenance_occurrences(maintenance_id,page_id,starts_at,ends_at) VALUES($1,$2,$3,$4)",
          [id, p.id, window.scheduled_start, window.scheduled_end],
        );
      const history = await (
        await h.call(`/api/v1/maintenances/${id}/occurrences`)
      ).json();
      expect(history.total).toBe(1);
      expect(history.occurrences[0]).toMatchObject({
        starts_at: window.scheduled_start,
        ends_at: window.scheduled_end,
      });
      const deletion = await h.call(`/api/v1/maintenances/${id}`, "DELETE");
      expect(deletion.status).toBe(409);
      expect(await deletion.text()).toContain("maintenance_has_history");
      expect(
        (
          await h.call(`/api/v1/maintenances/${id}`, "PATCH", {
            ...window,
            status: "completed",
          })
        ).status,
      ).toBe(200);
      expect(
        await scheduled_maintenances_at(
          h.db(),
          p.id,
          new Date("2026-10-26T10:30:00Z"),
        ),
      ).toEqual([]);
    });
    it("public series shows current and next within horizon; maintenance seconds do not make unmeasured days green", async () => {
      const p = await h.page(),
        c = await h.component(p.id);
      const r = await h.call(`/api/v1/pages/${p.id}/maintenances`, "POST", {
        title: "Nightly",
        scheduled_start: "2026-09-01T02:00:00Z",
        scheduled_end: "2026-09-01T02:45:00Z",
        rrule: "FREQ=DAILY",
        component_ids: [c],
      });
      expect(r.status).toBe(201);
      const rows = await scheduled_maintenances_at(
        h.db(),
        p.id,
        new Date("2026-10-01T02:15:00Z"),
      );
      expect(rows.map((r) => r.status)).toEqual(["in_progress", "scheduled"]);
      expect(rows[0].recurrence).toBe("Daily at 02:00 UTC for 45 min");
      expect(rows[0].key).not.toBe(rows[1].key);
      const days = (
        await page_series(
          h.db(),
          p.id,
          [c],
          new Date("2026-10-01T02:15:00Z"),
          90,
        )
      ).get(c)!;
      expect(
        days.every((d) => d.status === "unknown" && d.measured === null),
      ).toBe(true);
      expect(days.some((d) => d.maintenance_seconds > 0)).toBe(true);
    });
  },
);
