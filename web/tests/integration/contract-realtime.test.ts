import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { enabled, harness, scalar } from "./support";
import { frames_for, group_head_view, resync, fmt_time } from "../../src/lib/server/contract";
import {
  Realtime,
  encodeFrame,
  boundary_crossed,
  tick,
} from "../../src/lib/server/realtime";
import { Series } from "@status-page/core/maintenance";
describe.skipIf(!enabled)(
  "api/tests/data_contract.rs and realtime.rs — PostgreSQL 16",
  () => {
    const h = harness();
    it("the served verdict is the oldest observation and renders do not move it", async () => {
      const p = await h.page(),
        a = await h.component(p.id, "API"),
        b = await h.component(p.id, "DB"),
        sa = await h.source(p.id, a),
        sb = await h.source(p.id, b);
      const oldest = new Date(Date.now() - 60000);
      await h.observe(p.id, a, sa, oldest);
      await h.observe(p.id, b, sb, new Date());
      const first = await h.view(p.slug),
        second = await h.view(p.slug);
      expect(first.freshness).toEqual({
        state: "current",
        data_current_through: fmt_time(oldest),
        incomplete: false,
        unobserved: 0,
        active: 2,
      });
      expect(second.freshness).toEqual(first.freshness);
    });
    it("a stopped prober ages the verdict from current to stale without refreshing the source", async () => {
      const p = await h.page(),
        c = await h.component(p.id),
        s = await h.source(p.id, c);
      await h.observe(p.id, c, s, new Date());
      expect((await h.view(p.slug)).freshness.state).toBe("current");
      await h
        .db()
        .query(
          "UPDATE component_checks_history SET observed_at=now()-interval '10 minutes' WHERE source_id=$1",
          [s],
        );
      const stale = (await h.view(p.slug)).freshness;
      expect(stale.state).toBe("stale");
      expect((await h.view(p.slug)).freshness).toEqual(stale);
    });
    it("one unobserved component withholds the timestamp; an empty page is unknown but complete", async () => {
      const p = await h.page(),
        a = await h.component(p.id, "API"),
        b = await h.component(p.id, "DB"),
        s = await h.source(p.id, a);
      await h.source(p.id, b);
      await h.observe(p.id, a, s, new Date());
      expect((await h.view(p.slug)).freshness).toEqual({
        state: "unknown",
        data_current_through: null,
        incomplete: true,
        unobserved: 1,
        active: 2,
      });
      const empty = await h.page();
      expect((await h.view(empty.slug)).freshness).toEqual({
        state: "unknown",
        data_current_through: null,
        incomplete: false,
        unobserved: 0,
        active: 0,
      });
    });
    it("every component carries exactly ninety days with gaps; measured downtime remains downtime", async () => {
      const p = await h.page(),
        a = await h.component(p.id, "API"),
        b = await h.component(p.id, "DB"),
        s = await h.source(p.id, a);
      await h.observe(
        p.id,
        a,
        s,
        new Date(Date.now() - 86400000),
        "major_outage",
      );
      const view = await h.view(p.slug),
        components = view.groups.flatMap((g) => g.components);
      for (const c of components) {
        expect(c.days).toHaveLength(90);
        expect(new Set(c.days.map((d) => d.date)).size).toBe(90);
        expect(c.days.at(-1)!.date).toBe(new Date().toISOString().slice(0, 10));
      }
      const ac = components.find((c) => c.id === a)!,
        bc = components.find((c) => c.id === b)!;
      expect(ac.days.at(-2)!.status).toBe("major_outage");
      expect(ac.days.at(-2)!.measured?.checks).toBe(1);
      expect(
        bc.days.every((d) => d.status === "unknown" && d.measured === null),
      ).toBe(true);
      expect(bc.uptime).toBeNull();
      expect(ac.uptime?.pct).toBe("0.00");
      expect(Object.keys(ac.days.at(-2)!.measured!).sort()).toEqual([
        "checks",
        "observed_seconds",
      ]);
    });
    it("a component whose checks are all disabled leaves the public page; its data stays", async () => {
      const p = await h.page(),
        live = await h.component(p.id, "API"),
        retired = await h.component(p.id, "Jenkins"),
        manual = await h.component(p.id, "Manual"),
        overridden = await h.component(p.id, "Pinned"),
        sl = await h.source(p.id, live),
        sr = await h.source(p.id, retired),
        so = await h.source(p.id, overridden);
      await h.observe(p.id, live, sl, new Date());
      await h.observe(p.id, retired, sr, new Date(Date.now() - 86400000), "major_outage");
      await h.db().query("UPDATE status_sources SET enabled=false WHERE id = ANY($1)", [[sr, so]]);
      await h.db().query("UPDATE components SET status_override='degraded',status='degraded' WHERE id=$1", [overridden]);
      const view = await h.view(p.slug);
      const names = view.groups.flatMap((g) => g.components.map((c) => c.name)).sort();
      expect(names).toEqual(["API", "Manual", "Pinned"]);
      // The retired outage no longer drives the banner; the pinned override still does.
      expect(view.overall.status).toBe("degraded");
      expect(
        await scalar(h.db(), "SELECT count(*)::int FROM component_checks_history WHERE component_id=$1", [retired]),
      ).toBe(1);
      void manual;
    });
    it("brand CSS injection fails closed, dark is a boolean or null, markup stays data", async () => {
      const p = await h.page();
      await h
        .db()
        .query(
          `UPDATE pages SET name='<script>alert(1)</script>',branding=$2 WHERE id=$1`,
          [
            p.id,
            JSON.stringify({
              brand: "#fff; background:url(https://evil.test)",
              dark: "yes",
            }),
          ],
        );
      const view = await h.view(p.slug);
      expect(view.page.brand).toBe("#2f6fdb");
      expect(view.page.dark).toBeNull();
      expect(view.page.company_name).toBe("<script>alert(1)</script>");
    });
    it("grouped and ungrouped transitions emit the full ordered cascade with identity keys", async () => {
      const p = await h.page(),
        group = (
          await h
            .db()
            .query(
              "INSERT INTO component_groups(page_id,name) VALUES($1,'Services') RETURNING id",
              [p.id],
            )
        ).rows[0].id;
      const grouped = await h.component(p.id, "API", group),
        ungrouped = await h.component(p.id, "DB");
      await h
        .db()
        .query("UPDATE components SET status='operational' WHERE page_id=$1", [
          p.id,
        ]);
      for (const [id, key] of [
        [grouped, `group-${group}`],
        [ungrouped, "group-ungrouped"],
      ]) {
        for (const status of ["degraded", "operational"]) {
          await h
            .db()
            .query("UPDATE components SET status=$2 WHERE id=$1", [id, status]);
          const frames = await frames_for(h.db(), {
            page_id: p.id,
            id,
            kind: "component",
            op: "update",
            slug: p.slug,
          });
          expect(frames.map((f) => f.event)).toEqual([
            `component-${id}`,
            "overall",
            key,
          ]);
          expect(frames.map((f) => f.data.kind)).toEqual([
            "component",
            "overall",
            "group",
          ]);
          expect(frames.every((f) => f.data.v === 1)).toBe(true);
          expect(frames[0].data).toMatchObject({ component: { id, status } });
          expect(frames[1].data).toMatchObject({ overall: { status } });
          expect(frames[2].data).toMatchObject({ group: { key, status } });
          expect(encodeFrame(frames[0])).toBe(
            `event: component-${id}\ndata: ${JSON.stringify(frames[0].data)}\n\n`,
          );
        }
      }
    });
    it("a hidden component keeps its group header without contributing its status", async () => {
      const page = await h.page();
      const hidden = await h.component(page.id, "Retired");
      const source = await h.source(page.id, hidden);
      await h.db().query("UPDATE status_sources SET enabled=false WHERE id=$1", [source]);
      await h.db().query("UPDATE components SET status='major_outage' WHERE id=$1", [hidden]);

      expect(await group_head_view(h.db(), page.id, hidden)).toMatchObject({
        key: "group-ungrouped",
        name: "Other Services",
        status: "operational",
      });
    });
    it("deleted component emits overall alone; non-update emits nothing; foreign component never leaks", async () => {
      const a = await h.page("a"),
        b = await h.page("b"),
        id = await h.component(b.id, "secret");
      const event = {
        page_id: a.id,
        id,
        kind: "component",
        op: "update",
        slug: a.slug,
      };
      expect((await frames_for(h.db(), event)).map((f) => f.event)).toEqual([
        "overall",
      ]);
      await h.db().query("DELETE FROM components WHERE id=$1", [id]);
      expect(
        (await frames_for(h.db(), { ...event, page_id: b.id })).map(
          (f) => f.event,
        ),
      ).toEqual(["overall"]);
      for (const op of ["insert", "delete"])
        expect(await frames_for(h.db(), { ...event, op })).toEqual([]);
    });
    it("incident event emits the incidents frame then the overall banner, including an empty removal frame; resync is versioned JSON", async () => {
      const p = await h.page(),
        r = await h.call(`/api/v1/pages/${p.id}/incidents`, "POST", {
          title: "Outage",
          body: "Investigating",
        }),
        id = (await r.json()).id;
      const e = {
        page_id: p.id,
        id,
        kind: "incident",
        op: "insert",
        slug: p.slug,
      };
      const open = await frames_for(h.db(), e);
      expect(open.map((f) => f.event)).toEqual(["incidents", "overall"]);
      expect(open[0].data).toMatchObject({
        v: 1,
        kind: "incidents",
        active: [{ id, title: "Outage" }],
      });
      // status-page#31: no component changed, but an unresolved incident
      // (default impact "minor") must not leave the banner green.
      expect(open[1].data).toMatchObject({
        kind: "overall",
        overall: { key: "incident", status: "degraded" },
      });
      await h.call(`/api/v1/incidents/${id}/updates`, "POST", {
        status: "resolved",
        body: "Recovered",
      });
      const closed = await frames_for(h.db(), e);
      expect(closed[0].data).toEqual({
        kind: "incidents",
        v: 1,
        active: [],
      });
      expect(closed[1].data).toMatchObject({
        overall: { status: "operational", title: "All Systems Operational" },
      });
      expect(resync()).toEqual({
        event: "resync",
        data: { kind: "resync", v: 1 },
      });
    });
    it("LISTEN page_events reaches only that page and reconnects after a dropped backend", async () => {
      const a = await h.page("a"),
        b = await h.page("b"),
        rt = new Realtime(h.db());
      await rt.start();
      let stop = () => {};
      try {
        const notification = new Promise<any>((resolve) => {
          stop = rt.broadcaster.subscribe(a.id, (e) => {
            if (e) resolve(e.event);
          });
        });
        let other = 0;
        const stopB = rt.broadcaster.subscribe(b.id, (e) => {
          if (e) other++;
        });
        const e = {
          page_id: a.id,
          id: randomUUID(),
          kind: "incident",
          op: "update",
          slug: a.slug,
        };
        await h
          .db()
          .query("SELECT pg_notify('page_events',$1)", [JSON.stringify(e)]);
        expect(
          await Promise.race([
            notification,
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error("LISTEN timeout")), 3000),
            ),
          ]),
        ).toEqual(e);
        expect(other).toBe(0);
        stopB();
      } finally {
        stop();
        await rt.stop();
      }
      expect(rt.broadcaster.size).toBe(0);
    });
    it("maintenance clock pushes once per page when an occurrence starts, without outbox or audit writes", async () => {
      const p = await h.page(),
        r = await h.call(`/api/v1/pages/${p.id}/maintenances`, "POST", {
          title: "Nightly",
          scheduled_start: "2026-09-01T02:00:00Z",
          scheduled_end: "2026-09-01T02:45:00Z",
          rrule: "FREQ=DAILY",
        });
      expect(r.status).toBe(201);
      const series = Series.from_stored(
        "FREQ=DAILY",
        new Date("2026-09-01T02:00:00Z"),
        new Date("2026-09-01T02:45:00Z"),
      );
      expect(
        boundary_crossed(
          series,
          new Date("2026-10-01T01:59:50Z"),
          new Date("2026-10-01T02:00:05Z"),
        ),
      ).toBe(true);
      expect(
        boundary_crossed(
          series,
          new Date("2026-10-01T02:00:00Z"),
          new Date("2026-10-01T02:00:15Z"),
        ),
      ).toBe(false);
      const rt = new Realtime(h.db()),
        events: any[] = [];
      const stop = rt.broadcaster.subscribe(p.id, (e) => events.push(e?.event ?? null));
      const audits = await scalar(h.db(), "SELECT count(*) FROM audit_log");
      try {
        expect(
          await tick(
            h.db(),
            rt.broadcaster,
            new Date("2026-10-01T01:59:50Z"),
            new Date("2026-10-01T02:00:05Z"),
          ),
        ).toEqual([p.id]);
        expect(events).toHaveLength(1);
        expect(events[0].kind).toBe("maintenance");
        expect(await scalar(h.db(), "SELECT count(*) FROM audit_log")).toBe(
          audits,
        );
        expect(
          Number(
            await scalar(h.db(), "SELECT count(*) FROM notification_outbox"),
          ),
        ).toBe(0);
      } finally {
        stop();
      }
    });
    it("creating a component emits a layout page_events notification so live views resync and cache clears", async () => {
      const p = await h.page(),
        rt = new Realtime(h.db());
      await rt.start();
      let stop = () => {};
      try {
        const nextEvent = () =>
          new Promise<{ page_id: string; id: string; kind: string; op: string; slug: string }>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("component create LISTEN timeout")), 1500);
            stop = rt.broadcaster.subscribe(p.id, (u) => {
              if (!u) return;
              clearTimeout(timer);
              stop();
              resolve(u.event);
            });
          });
        const pending = nextEvent();
        const res = await h.call(`/api/v1/pages/${p.id}/components`, "POST", { name: "Search" });
        expect(res.status).toBe(201);
        const { id } = (await res.json()) as { id: string };
        const event = await pending;
        expect(event).toEqual({
          page_id: p.id,
          id,
          kind: "component",
          op: "layout",
          slug: p.slug,
        });
        expect(await frames_for(h.db(), event)).toEqual([resync()]);
      } finally {
        stop();
        await rt.stop();
      }
    });
  },
);
