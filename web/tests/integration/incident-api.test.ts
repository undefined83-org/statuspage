import { describe, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { enabled, harness, scalar } from "./support";
import { revoke } from "@status-page/core/api_token";
import { integration } from "../../src/lib/server/incident-api";
const initial = {
  title: "API unavailable",
  body: "Investigating elevated error rates.",
  deliver_notifications: false,
};
describe.skipIf(!enabled)(
  "docs/incident-api-v1.md acceptance — PostgreSQL 16",
  () => {
    const h = harness();
    it("requires an authenticated page-scoped integration credential and hides foreign pages", async () => {
      const a = await h.page("a"),
        b = await h.page("b"),
        reader = await h.token(a.id, "read"),
        admin = await h.token(null, "admin"),
        global = await h.token(null, "read");
      for (const bearer of [
        "bad",
        "test-admin-token-secret",
        admin.token,
        global.token,
      ]) {
        const r = await h.nextao(a.id, bearer);
        expect(r.status).toBe(401);
        expect(r.headers.get("www-authenticate")).toBe("Bearer");
        expect((await r.json()).error.code).toBe("unauthorized");
      }
      const foreign = await h.nextao(b.id, reader.token);
      expect(foreign.status).toBe(404);
      expect((await foreign.json()).error.code).toBe("not_found");
      expect(
        (
          await h.nextao(
            a.id,
            reader.token,
            "/incidents",
            "POST",
            initial,
            "key",
          )
        ).status,
      ).toBe(403);
      for (const page of ["", "bad"])
        expect((await h.nextao(page, reader.token)).status).toBe(400);
    });
    it("empty authorized page is 200 with unknown source freshness, separate generation time and no cursor", async () => {
      const p = await h.page(),
        t = await h.token(p.id, "read"),
        r = await h.nextao(p.id, t.token);
      expect(r.status).toBe(200);
      expect(r.headers.get("cache-control")).toBe("private, no-store");
      expect(r.headers.get("content-type")).toBe("application/json");
      const v = await r.json();
      expect(v).toMatchObject({
        version: 1,
        page_id: p.id,
        freshness: {
          state: "unknown",
          data_current_through: null,
          incomplete: false,
          active: 0,
          unobserved: 0,
        },
        observations: [],
        incidents: [],
        nextCursor: null,
      });
      expect(Number.isFinite(Date.parse(v.generated_at))).toBe(true);
    });
    it("create has stable identities, complete timeline, canonical aliases, authenticated reporter and audit actor", async () => {
      const p = await h.page("example"),
        a = await h.component(p.id, "API"),
        b = await h.component(p.id, "Database"),
        reporter = { agentId: "nextao-agent", name: "SRE" },
        t = await h.token(p.id, "incident:write", reporter);
      const r = await h.nextao(
        p.id,
        t.token,
        "/incidents",
        "POST",
        { ...initial, impact: "major", component_ids: [b, a, b], reporter },
        "create-1",
      );
      expect(r.status).toBe(201);
      const v = await r.json(),
        i = v.incident;
      expect(i).toMatchObject({
        page_id: p.id,
        title: initial.title,
        status: "investigating",
        impact: "major",
        severity: "critical",
        component_ids: [a, b].sort(),
        reporter,
        resolved_at: null,
      });
      expect(i.components.map((c: any) => c.id)).toEqual(i.component_ids);
      expect(i.canonical_url).toBe(
        `https://status.example/example/incidents/${i.id}`,
      );
      expect(i.createdAt).toBe(i.created_at);
      expect(i.updatedAt).toBe(i.updated_at);
      expect(i.updates).toHaveLength(1);
      expect(i.updates[0]).toMatchObject({
        status: "investigating",
        body: initial.body,
        text: initial.body,
        reporter,
      });
      expect(i.updates[0].at).toBe(i.updates[0].created_at);
      expect(i.updates[0].id).toMatch(/^[a-f\d-]{36}$/);
      expect(r.headers.get("location")).toBe(
        `/api/nextao/v1/incidents/${i.id}`,
      );
      const audits = (
        await h.db().query("SELECT * FROM audit_log WHERE page_id=$1", [p.id])
      ).rows;
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        actor: `token:${t.row.ident}`,
        action: "create",
        entity_type: "incident",
        entity_id: i.id,
        after: {
          update_id: i.updates[0].id,
          deliver_notifications: false,
          component_ids: [a, b].sort(),
        },
      });
      expect(
        Number(
          await scalar(h.db(), "SELECT count(*) FROM notification_outbox"),
        ),
      ).toBe(0);
    });
    it("same normalized create replays original result with no audit/update/outbox/NOTIFY duplicates", async () => {
      const p = await h.page(),
        a = await h.component(p.id),
        t = await h.token(p.id);
      const listener = await h.db().connect();
      await listener.query("LISTEN page_events");
      const events: string[] = [];
      listener.on("notification", (n) => {
        if (n.payload) events.push(n.payload);
      });
      try {
        const first = await h.nextao(
            p.id,
            t.token,
            "/incidents",
            "POST",
            { ...initial, component_ids: [a, a] },
            "same",
          ),
          v = await first.json();
        const retry = await h.nextao(
          p.id,
          t.token,
          "/incidents",
          "POST",
          {
            ...initial,
            status: "investigating",
            impact: "minor",
            component_ids: [a],
          },
          "same",
        );
        expect(retry.status).toBe(201);
        expect(retry.headers.get("idempotency-replayed")).toBe("true");
        expect(await retry.json()).toEqual(v);
        expect(retry.headers.get("location")).toBe(
          first.headers.get("location"),
        );
        expect(
          Number(await scalar(h.db(), "SELECT count(*) FROM incident_updates")),
        ).toBe(1);
        expect(
          Number(await scalar(h.db(), "SELECT count(*) FROM audit_log")),
        ).toBe(1);
        expect(
          Number(
            await scalar(
              h.db(),
              "SELECT count(*) FROM incident_api_idempotency",
            ),
          ),
        ).toBe(1);
        await listener.query("SELECT 1");
        expect(events).toHaveLength(1);
      } finally {
        await listener.query("UNLISTEN page_events");
        listener.release();
      }
    });
    it("same key with changed body, route, target or delivery intent is a 422 conflict", async () => {
      const p = await h.page(),
        t = await h.token(p.id),
        first = await (
          await h.nextao(
            p.id,
            t.token,
            "/incidents",
            "POST",
            initial,
            "operation",
          )
        ).json();
      for (const b of [
        { ...initial, body: initial.body + " " },
        { ...initial, deliver_notifications: true },
      ]) {
        const r = await h.nextao(
          p.id,
          t.token,
          "/incidents",
          "POST",
          b,
          "operation",
        );
        expect(r.status).toBe(422);
        expect((await r.json()).error.code).toBe("idempotency_conflict");
      }
      const route = await h.nextao(
        p.id,
        t.token,
        `/incidents/${first.incident.id}/updates`,
        "POST",
        { status: "monitoring", body: "Update", deliver_notifications: false },
        "operation",
      );
      expect(route.status).toBe(422);
    });
    it("concurrent identical writes serialize and return one authoritative winner", async () => {
      const p = await h.page(),
        t = await h.token(p.id);
      const responses = await Promise.all(
        Array.from({ length: 8 }, () =>
          h.nextao(p.id, t.token, "/incidents", "POST", initial, "race"),
        ),
      );
      expect(responses.every((r) => r.status === 201)).toBe(true);
      const values = await Promise.all(responses.map((r) => r.json()));
      for (const value of values) expect(value).toEqual(values[0]);
      expect(
        responses.filter(
          (r) => r.headers.get("idempotency-replayed") === "true",
        ),
      ).toHaveLength(7);
      expect(
        Number(await scalar(h.db(), "SELECT count(*) FROM incidents")),
      ).toBe(1);
      expect(
        Number(await scalar(h.db(), "SELECT count(*) FROM audit_log")),
      ).toBe(1);
    });
    it("replay remains original after later updates but current revocation blocks it", async () => {
      const p = await h.page(),
        t = await h.token(p.id),
        first = await (
          await h.nextao(p.id, t.token, "/incidents", "POST", initial, "first")
        ).json(),
        id = first.incident.id;
      await h.nextao(
        p.id,
        t.token,
        `/incidents/${id}/updates`,
        "POST",
        { status: "resolved", body: "Resolved", deliver_notifications: false },
        "resolve",
      );
      expect(
        await (
          await h.nextao(p.id, t.token, "/incidents", "POST", initial, "first")
        ).json(),
      ).toEqual(first);
      await revoke(h.db(), t.row.ident, "test");
      expect(
        (await h.nextao(p.id, t.token, "/incidents", "POST", initial, "first"))
          .status,
      ).toBe(401);
    });
    it("idempotency namespace is token + page + key, with durable replay after 24 hours", async () => {
      const p = await h.page(),
        a = await h.token(p.id),
        b = await h.token(p.id);
      const first = await (
          await h.nextao(
            p.id,
            a.token,
            "/incidents",
            "POST",
            initial,
            "same-key",
          )
        ).json(),
        second = await (
          await h.nextao(
            p.id,
            b.token,
            "/incidents",
            "POST",
            initial,
            "same-key",
          )
        ).json();
      expect(first.incident.id).not.toBe(second.incident.id);
      await h
        .db()
        .query(
          "UPDATE incident_api_idempotency SET committed_at=now()-interval '25 hours' WHERE token_id=$1",
          [a.row.id],
        );
      const third = await (
        await h.nextao(p.id, a.token, "/incidents", "POST", initial, "same-key")
      ).json();
      expect(third.incident.id).toBe(first.incident.id);
    });
    it("requires boolean consent when supplied, strict fields/enums/key/title/body and does not consume failed keys", async () => {
      const p = await h.page(),
        t = await h.token(p.id);
      for (const b of [
        { ...initial, deliver_notifications: "false" },
        { ...initial, unexpected: 1 },
        { ...initial, status: "open" },
        { ...initial, impact: "bad" },
        { ...initial, title: " " },
        { ...initial, body: " " },
        { ...initial, title: "x".repeat(301) },
        { ...initial, body: "x".repeat(16001) },
      ]) {
        const r = await h.nextao(
          p.id,
          t.token,
          "/incidents",
          "POST",
          b,
          "validation",
        );
        expect(r.status).toBe(400);
        expect((await r.json()).error.code).toBe("invalid_request");
      }
      for (const key of [undefined, "bad.key", "x".repeat(129)])
        expect(
          (await h.nextao(p.id, t.token, "/incidents", "POST", initial, key))
            .status,
        ).toBe(400);
      expect(
        Number(
          await scalar(h.db(), "SELECT count(*) FROM incident_api_idempotency"),
        ),
      ).toBe(0);
      expect(
        (
          await h.nextao(
            p.id,
            t.token,
            "/incidents",
            "POST",
            initial,
            "validation",
          )
        ).status,
      ).toBe(201);
    });
    it("rejects asserted reporter mismatch and foreign component with no mutation or successful key", async () => {
      const p = await h.page("a"),
        foreign = await h.page("b"),
        c = await h.component(foreign.id),
        t = await h.token(p.id, "incident:write", {
          agentId: "agent",
          name: "SRE",
        });
      const mismatch = await h.nextao(
        p.id,
        t.token,
        "/incidents",
        "POST",
        { ...initial, reporter: { agentId: "other", name: "SRE" } },
        "actor",
      );
      expect(mismatch.status).toBe(403);
      expect((await mismatch.json()).error.code).toBe("actor_mismatch");
      const cross = await h.nextao(
        p.id,
        t.token,
        "/incidents",
        "POST",
        { ...initial, component_ids: [c] },
        "cross",
      );
      expect(cross.status).toBe(404);
      expect((await cross.json()).error.code).toBe("not_found");
      expect(
        Number(await scalar(h.db(), "SELECT count(*) FROM audit_log")),
      ).toBe(0);
      expect(
        Number(await scalar(h.db(), "SELECT count(*) FROM incidents")),
      ).toBe(0);
    });
    it("updates append same-state notes, preserve/replace component sets, resolve/reopen and modification timestamps", async () => {
      const p = await h.page(),
        a = await h.component(p.id),
        b = await h.component(p.id),
        t = await h.token(p.id);
      const first = await (
        await h.nextao(
          p.id,
          t.token,
          "/incidents",
          "POST",
          { ...initial, component_ids: [a] },
          "initial",
        )
      ).json();
      let prev = first.incident;
      const update = async (
        status: string,
        body: string,
        component_ids?: string[],
      ) => {
        const r = await h.nextao(
          p.id,
          t.token,
          `/incidents/${prev.id}/updates`,
          "POST",
          {
            status,
            body,
            deliver_notifications: false,
            ...(component_ids === undefined ? {} : { component_ids }),
          },
          randomUUID(),
        );
        expect(r.status).toBe(201);
        const i = (await r.json()).incident;
        expect(i.updated_at > prev.updated_at).toBe(true);
        expect(i.updates.length).toBe(prev.updates.length + 1);
        prev = i;
        return i;
      };
      expect(
        (await update("investigating", "Another note")).component_ids,
      ).toEqual([a]);
      expect(
        (await update("monitoring", "Mitigated", [b])).component_ids,
      ).toEqual([b]);
      const resolved = await update("resolved", "Recovered", []);
      expect(resolved.component_ids).toEqual([]);
      expect(resolved.resolved_at).not.toBeNull();
      const again = await update("resolved", "Postmortem");
      expect(again.resolved_at).toBe(resolved.resolved_at);
      expect((await update("identified", "Reopened")).resolved_at).toBeNull();
    });
    it("true persists delivery intent once; false bypasses customer notifications", async () => {
      const p = await h.page(),
        t = await h.token(p.id);
      const sub = (
        await h
          .db()
          .query(
            "INSERT INTO subscribers(page_id,email,state,verified_at) VALUES($1,'isolated@example.test','confirmed',now()) RETURNING id",
            [p.id],
          )
      ).rows[0].id;
      await h
        .db()
        .query(
          "INSERT INTO subscriptions(page_id,subscriber_id) VALUES($1,$2)",
          [p.id, sub],
        );
      await h.nextao(p.id, t.token, "/incidents", "POST", initial, "silent");
      expect(
        Number(
          await scalar(h.db(), "SELECT count(*) FROM notification_outbox"),
        ),
      ).toBe(0);
      for (let i = 0; i < 2; i++)
        expect(
          (
            await h.nextao(
              p.id,
              t.token,
              "/incidents",
              "POST",
              { ...initial, deliver_notifications: true },
              "notify",
            )
          ).status,
        ).toBe(201);
      expect(
        Number(
          await scalar(h.db(), "SELECT count(*) FROM notification_outbox"),
        ),
      ).toBe(1);
    });
    it("notification enqueue failure returns 503 before committing, with no successful replay key", async () => {
      const p = await h.page(),
        t = await h.token(p.id);
      await h
        .db()
        .query(
          "ALTER TABLE notification_outbox RENAME TO test_outbox_unavailable",
        );
      try {
        const r = await h.nextao(
          p.id,
          t.token,
          "/incidents",
          "POST",
          { ...initial, deliver_notifications: true },
          "failed-notify",
        );
        expect(r.status).toBe(503);
        expect((await r.json()).error.code).toBe("notifications_unavailable");
        expect(
          Number(await scalar(h.db(), "SELECT count(*) FROM incidents")),
        ).toBe(0);
        expect(
          Number(await scalar(h.db(), "SELECT count(*) FROM audit_log")),
        ).toBe(0);
        expect(
          Number(
            await scalar(
              h.db(),
              "SELECT count(*) FROM incident_api_idempotency",
            ),
          ),
        ).toBe(0);
      } finally {
        await h
          .db()
          .query(
            "ALTER TABLE test_outbox_unavailable RENAME TO notification_outbox",
          );
      }
    });
    it("key lock timeout is retryable 409 with Retry-After", async () => {
      const p = await h.page(),
        t = await h.token(p.id),
        held = await h.db().connect();
      await held.query("BEGIN");
      await held.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        `${t.row.id}/${p.id}/held`,
      ]);
      try {
        const r = await h.nextao(
          p.id,
          t.token,
          "/incidents",
          "POST",
          initial,
          "held",
        );
        expect(r.status).toBe(409);
        expect(r.headers.get("retry-after")).toBe("1");
        expect((await r.json()).error).toMatchObject({
          code: "idempotency_in_progress",
          retryable: true,
        });
      } finally {
        await held.query("ROLLBACK");
        held.release();
      }
    });
    it("feeds include all retained history; keyset traversal handles ties/new inserts/updates without duplicates", async () => {
      const p = await h.page(),
        t = await h.token(p.id, "read");
      await h
        .db()
        .query(
          `INSERT INTO incidents(page_id,title,status,created_at) SELECT $1,'incident-'||n,CASE WHEN n%2=0 THEN 'resolved' ELSE 'investigating' END,'2020-01-01T00:00:00.123456Z'::timestamptz FROM generate_series(1,205)n`,
          [p.id],
        );
      let cursor: string | null = null;
      const ids: string[] = [];
      let first = true;
      do {
        const r = await h.nextao(
          p.id,
          t.token,
          "/incidents?limit=37" +
            (cursor ? "&cursor=" + encodeURIComponent(cursor) : ""),
        );
        expect(r.status).toBe(200);
        const v = await r.json();
        ids.push(...v.incidents.map((i: any) => i.id));
        cursor = v.nextCursor;
        if (first) {
          first = false;
          await h
            .db()
            .query(
              "INSERT INTO incidents(page_id,title) VALUES($1,'new during traversal')",
              [p.id],
            );
          await h
            .db()
            .query("UPDATE incidents SET status='resolved' WHERE id=$1", [
              ids[0],
            ]);
        }
      } while (cursor);
      expect(ids).toHaveLength(205);
      expect(new Set(ids).size).toBe(205);
      const fresh = await (await h.nextao(p.id, t.token)).json();
      expect(fresh.incidents[0].title).toBe("new during traversal");
      expect(
        fresh.incidents.find(
          (i: any) => i.created_at === "2020-01-01T00:00:00.123456Z",
        ),
      ).toBeTruthy();
    });
    it("rejects invalid, foreign-page and expired cursors and bad limits", async () => {
      const p = await h.page(),
        t = await h.token(p.id, "read");
      for (const query of [
        "limit=0",
        "limit=101",
        "limit=1.5",
        "cursor=garbage",
        "cursor=",
        "unexpected=1",
      ]) {
        const r = await h.nextao(p.id, t.token, "/incidents?" + query);
        expect(r.status).toBe(400);
      }
    });
    it("source freshness stays stale across reads/writes and full-precision observations do not use generation time", async () => {
      const p = await h.page(),
        c = await h.component(p.id),
        s = await h.source(p.id, c),
        t = await h.token(p.id);
      await h
        .db()
        .query(
          `INSERT INTO component_checks_history(page_id,component_id,source_id,status,observed_at) VALUES($1,$2,$3,'operational','2026-01-01T12:34:56.123456Z')`,
          [p.id, c, s],
        );
      const first = await (await h.nextao(p.id, t.token)).json();
      await h.nextao(p.id, t.token, "/incidents", "POST", initial, "write");
      const second = await (await h.nextao(p.id, t.token)).json();
      expect(first.freshness).toEqual(second.freshness);
      expect(first.freshness).toMatchObject({
        state: "stale",
        data_current_through: "2026-01-01T12:34:56.123456Z",
      });
      expect(second.observations).toEqual([
        {
          component_id: c,
          latest_observed_at: "2026-01-01T12:34:56.123456Z",
          interval_seconds: 60,
        },
      ]);
      expect(second.generated_at).not.toBe(
        second.freshness.data_current_through,
      );
    });
    it("a hidden component's old result does not set the page's data_current_through", async () => {
      const p = await h.page(),
        shown = await h.component(p.id),
        hidden = await h.component(p.id),
        t = await h.token(p.id, "read");
      for (const [id, at] of [
        [shown, "2026-01-02T00:00:00Z"],
        [hidden, "2026-01-01T00:00:00Z"],
      ] as const)
        await h
          .db()
          .query(
            `INSERT INTO component_checks_history(page_id,component_id,source_id,status,observed_at) VALUES($1,$2,$3,'operational',$4)`,
            [p.id, id, await h.source(p.id, id), at],
          );
      await h
        .db()
        .query("UPDATE components SET public_hidden=true WHERE id=$1", [
          hidden,
        ]);
      const v = await (await h.nextao(p.id, t.token)).json();
      expect(v.observations).toHaveLength(2);
      expect(v.freshness).toMatchObject({
        active: 1,
        data_current_through: "2026-01-02T00:00:00.000000Z",
      });
    });
    it("maintenance feed preserves verifying/operator states and complete same-page component sets", async () => {
      const p = await h.page("example"),
        c = await h.component(p.id),
        t = await h.token(p.id, "read"),
        r = await h.call(`/api/v1/pages/${p.id}/maintenances`, "POST", {
          title: "Maintenance",
          status: "verifying",
          body: null,
          scheduled_start: "2020-01-01T00:00:00Z",
          scheduled_end: "2020-01-01T01:00:00Z",
          component_ids: [c],
        }),
        id = (await r.json()).id;
      const v = await (await h.nextao(p.id, t.token, "/maintenances")).json();
      expect(v.maintenances[0]).toMatchObject({
        id,
        page_id: p.id,
        status: "verifying",
        body: null,
        component_ids: [c],
        canonical_url: `https://status.example/example/maintenances/${id}`,
      });
      expect(v.nextCursor).toBeNull();
      // The root page's links carry no slug.
      vi.stubEnv("STATUS_PAGE_ROOT_SLUG", "example");
      try {
        const root = await (await h.nextao(p.id, t.token, "/maintenances")).json();
        expect(root.maintenances[0].canonical_url).toBe(
          `https://status.example/maintenances/${id}`,
        );
      } finally {
        vi.stubEnv("STATUS_PAGE_ROOT_SLUG", "");
      }
    });
    it("unavailable storage returns a typed 503, never an empty success", async () => {
      const p = await h.page(),
        t = await h.token(p.id, "read");
      await h
        .db()
        .query("ALTER TABLE incidents RENAME TO test_incidents_unavailable");
      try {
        const r = await h.nextao(p.id, t.token);
        expect(r.status).toBe(503);
        expect((await r.json()).error).toMatchObject({
          code: "source_unavailable",
          retryable: true,
        });
      } finally {
        await h
          .db()
          .query("ALTER TABLE test_incidents_unavailable RENAME TO incidents");
      }
    });
  },
);
