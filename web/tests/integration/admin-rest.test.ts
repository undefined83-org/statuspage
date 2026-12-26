import { describe, it, expect } from "vitest";
import { enabled, harness, scalar } from "./support";
import { sign, set_cookie } from "../../src/lib/server/session";
import { create, revoke, verify } from "@status-page/core/api_token";
import { grant_admin } from "@status-page/core/admin_identity";
import { randomUUID } from "node:crypto";
describe.skipIf(!enabled)(
  "api/tests/admin_rest.rs, admin_reads.rs and admin_token.rs — PostgreSQL 16",
  () => {
    const h = harness();
    it("unauthorized_without_token and wrong_token_rejected", async () => {
      for (const headers of [{}, { authorization: "Bearer wrong" }] as Record<
        string,
        string
      >[])
        expect(
          (
            await h.call(
              "/api/v1/pages",
              "POST",
              { slug: "x", name: "X" },
              headers,
            )
          ).status,
        ).toBe(401);
    });
    it("full_create_chain_and_audit_log; same_group_name_resolves_to_one_group", async () => {
      const p = await h.call("/api/v1/pages", "POST", { slug: "x", name: "X" });
      expect(p.status).toBe(201);
      const page = await p.json();
      expect(
        (await h.call("/api/v1/pages", "POST", { slug: "x", name: "again" }))
          .status,
      ).toBe(409);
      const components = await Promise.all(
        ["API", "Database"].map((name) =>
          h.call(`/api/v1/pages/${page.id}/components`, "POST", {
            name,
            description: "desc",
            group: "Services",
          }),
        ),
      );
      expect(components.every((r) => r.status === 201)).toBe(true);
      const id = (await components[0].json()).id;
      expect(
        Number(
          await scalar(
            h.db(),
            "SELECT count(*) FROM component_groups WHERE page_id=$1",
            [page.id],
          ),
        ),
      ).toBe(1);
      const source = await h.call(`/api/v1/components/${id}/sources`, "POST", {
        kind: "http",
        config: { url: "https://example.test" },
      });
      expect(source.status).toBe(201);
      const override = await h.call(`/api/v1/components/${id}/status`, "POST", {
        status: "degraded",
      });
      expect(override.status).toBe(200);
      expect(await override.json()).toEqual({ status: "degraded" });
      const clear = await h.call(`/api/v1/components/${id}/status`, "POST", {
        status: null,
      });
      expect((await clear.json()).status).toBe("unknown");
      const audits = (
        await h
          .db()
          .query(
            "SELECT actor,action,entity_type FROM audit_log WHERE page_id=$1",
            [page.id],
          )
      ).rows;
      expect(audits).toHaveLength(6);
      expect(audits.every((r) => r.actor === "token:service")).toBe(true);
      expect(
        audits.filter((r) => r.action === "set_status_override"),
      ).toHaveLength(2);
      const list = await (await h.call("/api/v1/pages")).json();
      expect(list).toEqual([{ id: page.id, slug: "x", name: "X" }]);
    });
    it("rejects invalid override/source and missing page/component before mutation", async () => {
      const p = await h.page(),
        id = await h.component(p.id);
      for (const status of ["unknown", "not-a-status"])
        expect(
          (await h.call(`/api/v1/components/${id}/status`, "POST", { status }))
            .status,
        ).toBe(400);
      expect(
        (
          await h.call(`/api/v1/components/${id}/sources`, "POST", {
            kind: "bogus",
            config: {},
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await h.call(`/api/v1/pages/${randomUUID()}/components`, "POST", {
            name: "missing",
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await h.call(`/api/v1/components/${randomUUID()}/sources`, "POST", {
            kind: "http",
            config: {},
          })
        ).status,
      ).toBe(404);
      expect(
        Number(await scalar(h.db(), "SELECT count(*) FROM audit_log")),
      ).toBe(0);
    });
    const cookie = (sub: string, epoch = 0) =>
      set_cookie(
        sign(
          { sub, epoch, exp: Math.floor(Date.now() / 1000) + 3600 },
          Buffer.alloc(32, 3),
        ),
      );
    it.each([
      [true, 0, 201],
      [false, 0, 403],
      [true, 1, 401],
    ])(
      "session role/epoch matrix admin=%s epoch=%s",
      async (is_admin, session_epoch, status) => {
        await h
          .db()
          .query(
            "INSERT INTO admin_users(user_id,is_admin,session_epoch) VALUES($1,$2,$3)",
            ["user", is_admin, session_epoch],
          );
        expect(
          (
            await h.call(
              "/api/v1/pages",
              "POST",
              { slug: "cookie", name: "Cookie" },
              { cookie: cookie("user"), origin: "https://status.example" },
            )
          ).status,
        ).toBe(status);
      },
    );
    it("session_bad_signature_unauthorized; bearer_admits_despite_stale_cookie", async () => {
      const bad = sign(
        { sub: "user", epoch: 0, exp: Math.floor(Date.now() / 1000) + 3600 },
        Buffer.alloc(32, 9),
      );
      expect(
        (
          await h.call(
            "/api/v1/pages",
            "POST",
            { slug: "bad", name: "Bad" },
            { cookie: set_cookie(bad) },
          )
        ).status,
      ).toBe(401);
      expect(
        (
          await h.call(
            "/api/v1/pages",
            "POST",
            { slug: "fallback", name: "Fallback" },
            {
              cookie: cookie("unknown"),
              authorization: "Bearer test-admin-token-secret",
            },
          )
        ).status,
      ).toBe(201);
    });
    it("admin_no_mutating_get", async () => {
      const p = await h.page(),
        c = await h.component(p.id);
      for (const path of [
        `/pages/${p.id}/components`,
        `/components/${c}/sources`,
        `/components/${c}/status`,
        `/pages/${p.id}/incidents`,
        `/incidents/${randomUUID()}/updates`,
        `/pages/${p.id}/maintenances`,
      ])
        expect((await h.call("/api/v1" + path)).status).toBe(405);
      expect(
        Number(await scalar(h.db(), "SELECT count(*) FROM audit_log")),
      ).toBe(0);
    });
    it("workspace reads require auth and missing page is 404", async () => {
      expect((await h.call("/api/v1/pages", "GET", undefined, {})).status).toBe(
        401,
      );
      expect((await h.call(`/api/v1/pages/${randomUUID()}`)).status).toBe(404);
    });
    it("subscriber roster paginates by id and returns only the requested page", async () => {
      const page = await h.page();
      const foreign = await h.page();
      const component = await h.component(page.id);
      const incident = await scalar(
        h.db(),
        "INSERT INTO incidents(page_id,title) VALUES($1,'Incident') RETURNING id",
        [page.id],
      );
      const first = "00000000-0000-0000-0000-000000000001";
      const second = "00000000-0000-0000-0000-000000000003";
      const created = "2026-01-02T03:04:05.000Z";
      await h.db().query(
        `INSERT INTO subscribers(id,page_id,email,state,verified_at,created_at,pending_subscription)
         VALUES ($1,$3,'first@example.test','confirmed',$5,$5,NULL),
                ('00000000-0000-0000-0000-000000000002',$4,'foreign@example.test','confirmed',$5,$5,NULL),
                ($2,$3,'second@example.test','pending',NULL,$5,'{"type":"components"}')`,
        [first, second, page.id, foreign.id, created],
      );
      await h
        .db()
        .query(
          "INSERT INTO subscriptions(page_id,subscriber_id,component_id) VALUES ($1,$2,NULL),($1,$2,$3)",
          [page.id, first, component],
        );
      await h
        .db()
        .query(
          "INSERT INTO incident_subscriptions(page_id,subscriber_id,incident_id) VALUES ($1,$2,$3)",
          [page.id, first, incident],
        );

      const path = `/api/v1/pages/${page.id}/subscribers`;
      const response = await h.call(`${path}?limit=1`);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        subscribers: [
          {
            id: first,
            email: "first@example.test",
            state: "confirmed",
            scope: ["component", "incident", "page"],
            created_at: created,
          },
        ],
        nextCursor: first,
      });
      expect(
        await (await h.call(`${path}?limit=1&cursor=${first}`)).json(),
      ).toEqual({
        subscribers: [
          {
            id: second,
            email: "second@example.test",
            state: "pending",
            scope: ["component"],
            created_at: created,
          },
        ],
        nextCursor: null,
      });
    });
    it("subscriber roster filters by state and defaults to at most 100 rows", async () => {
      const page = await h.page();
      const path = `/api/v1/pages/${page.id}/subscribers`;
      await h.db().query(
        `INSERT INTO subscribers(page_id,email)
         SELECT $1,'pending-'||n||'@example.test' FROM generate_series(1,101) n`,
        [page.id],
      );
      const id = await scalar(
        h.db(),
        "INSERT INTO subscribers(page_id,email,state,unsubscribed_at) VALUES($1,'former@example.test','unsubscribed',now()) RETURNING id",
        [page.id],
      );
      const roster = await (await h.call(path)).json();
      expect(roster.subscribers).toHaveLength(100);
      expect(roster.nextCursor).toBe(roster.subscribers[99].id);
      const filtered = await (
        await h.call(`${path}?state=unsubscribed`)
      ).json();
      expect(filtered).toEqual({
        subscribers: [
          expect.objectContaining({ id, state: "unsubscribed", scope: [] }),
        ],
        nextCursor: null,
      });
      for (const query of [
        "limit=101",
        "limit=0",
        "limit=1.5",
        "state=active",
        "cursor=bad",
      ])
        expect((await h.call(`${path}?${query}`)).status).toBe(400);
    });
    it("reads one subscriber and unsubscribes it, keeping the row and its choices", async () => {
      const page = await h.page();
      const foreign = await h.page();
      const component = await h.component(page.id);
      const sub = await scalar(
        h.db(),
        "INSERT INTO subscribers(page_id,email,state,verified_at) VALUES($1,'kept@example.test','confirmed',now()) RETURNING id",
        [page.id],
      );
      await h.db().query(
        "INSERT INTO subscriptions(page_id,subscriber_id,component_id) VALUES($1,$2,$3)",
        [page.id, sub, component],
      );
      await h.db().query(
        `INSERT INTO notification_outbox(page_id,subscriber_id,kind,event_key,payload,state)
         VALUES ($1,$2,'verify','queued','{}','pending'),($1,$2,'verify','done','{}','sent')`,
        [page.id, sub],
      );
      const path = `/api/v1/pages/${page.id}/subscribers/${sub}`;
      const read = await h.call(path);
      expect(read.status).toBe(200);
      expect(read.headers.get("cache-control")).toBe("no-store");
      expect(await read.json()).toMatchObject({ id: sub, email: "kept@example.test", state: "confirmed", scope: ["component"] });

      const elsewhere = `/api/v1/pages/${foreign.id}/subscribers/${sub}`;
      expect((await h.call(elsewhere, "DELETE")).status).toBe(404);
      expect(await scalar(h.db(), "SELECT state FROM subscribers WHERE id=$1", [sub])).toBe("confirmed");
      expect(await scalar(h.db(), "SELECT state FROM notification_outbox WHERE subscriber_id=$1 AND event_key='queued'", [sub])).toBe("pending");
      expect(await scalar(h.db(), "SELECT count(*)::int FROM audit_log WHERE entity_id=$1", [sub])).toBe(0);

      const gone = await h.call(path, "DELETE");
      expect(gone.status).toBe(200);
      expect(await gone.json()).toMatchObject({ id: sub, state: "unsubscribed", scope: ["component"] });
      expect(
        (await h.db().query("SELECT event_key,state FROM notification_outbox WHERE subscriber_id=$1 ORDER BY event_key", [sub])).rows,
      ).toEqual([{ event_key: "done", state: "sent" }, { event_key: "queued", state: "cancelled" }]);
      expect(await scalar(h.db(), "SELECT unsubscribed_at IS NOT NULL FROM subscribers WHERE id=$1", [sub])).toBe(true);
      expect((await h.call(path, "DELETE")).status).toBe(200);
      const audit = (
        await h.db().query("SELECT actor,before,after FROM audit_log WHERE entity_id=$1 AND action='unsubscribe'", [sub])
      ).rows;
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ before: { state: "confirmed" }, after: { state: "unsubscribed" } });
      expect(audit[0].actor).toBe("token:service");

      expect((await h.call(elsewhere)).status).toBe(404);
      expect((await h.call(`/api/v1/pages/${page.id}/subscribers/bad`)).status).toBe(400);
      expect((await h.call(path, "GET", undefined, {})).status).toBe(401);
      expect((await h.call(path, "DELETE", undefined, {})).status).toBe(401);
      expect((await h.call(path, "PATCH", {})).status).toBe(405);
    });
    it("subscriber roster requires admin authorization and returns 404 for an unknown page", async () => {
      const page = await h.page();
      const path = `/api/v1/pages/${page.id}/subscribers`;
      expect((await h.call(path, "GET", undefined, {})).status).toBe(401);
      const response = await h.call(
        `/api/v1/pages/${randomUUID()}/subscribers`,
      );
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("page not found");
      expect(await (await h.call(path)).json()).toEqual({
        subscribers: [],
        nextCursor: null,
      });
    });
    it("workspace keeps all active plus twenty resolved, scoping every child to its page", async () => {
      const a = await h.page("a"),
        b = await h.page("b");
      await h.component(a.id, "A");
      await h.component(b.id, "B");
      await h
        .db()
        .query(
          `INSERT INTO incidents(page_id,title,status,resolved_at) SELECT $1,'resolved-'||n,'resolved',now()-n*interval '1 hour' FROM generate_series(1,25)n`,
          [a.id],
        );
      await h
        .db()
        .query(
          `INSERT INTO incidents(page_id,title,status) SELECT $1,'active-'||n,'investigating' FROM generate_series(1,24)n`,
          [a.id],
        );
      await h
        .db()
        .query("INSERT INTO incidents(page_id,title) VALUES($1,'foreign')", [
          b.id,
        ]);
      const detail = await (await h.call(`/api/v1/pages/${a.id}`)).json();
      expect(detail.components.map((c: any) => c.name)).toEqual(["A"]);
      expect(detail.incidents).toHaveLength(44);
      expect(
        detail.incidents.filter((i: any) => i.status !== "resolved"),
      ).toHaveLength(24);
      expect(detail.incidents.some((i: any) => i.title === "foreign")).toBe(
        false,
      );
    });
    it("page-bound admin tokens cannot create components on either page", async () => {
      const a = await h.page("token-page-a"),
        b = await h.page("token-page-b");
      const token = await create(
        h.db(),
        "bound admin",
        "admin",
        a.id,
        "test",
        null,
      );
      for (const page of [a, b]) {
        const response = await h.call(
          `/api/v1/pages/${page.id}/components`,
          "POST",
          { name: "Forbidden" },
          { authorization: `Bearer ${token.token}` },
        );
        expect(response.status).toBe(401);
      }
      expect(
        Number(await scalar(h.db(), "SELECT count(*) FROM components")),
      ).toBe(0);
      expect(
        Number(await scalar(h.db(), "SELECT count(*) FROM audit_log")),
      ).toBe(0);
    });
    it("admin token passes, read token does not; revoked, expired and tampered secrets fail", async () => {
      const a = await create(h.db(), "admin", "admin", null, "test", null),
        r = await create(h.db(), "read", "read", null, "test", null),
        e = await create(h.db(), "expired", "admin", null, "test", new Date(0));
      const req = (bearer: string, slug: string) =>
        h.call(
          "/api/v1/pages",
          "POST",
          { slug, name: slug },
          { authorization: "Bearer " + bearer },
        );
      expect((await req(a.token, "allowed")).status).toBe(201);
      expect((await req(r.token, "read")).status).toBe(401);
      expect((await req(e.token, "expired")).status).toBe(401);
      expect((await req(a.token + "x", "tampered")).status).toBe(401);
      expect(
        await scalar(
          h.db(),
          "SELECT actor FROM audit_log WHERE entity_type='page'",
        ),
      ).toBe(`token:${a.row.ident}`);
      await revoke(h.db(), a.row.ident, "test");
      expect((await req(a.token, "revoked")).status).toBe(401);
    });
    it("every minted token round trips through verify and grant_admin is idempotent", async () => {
      for (let i = 0; i < 50; i++) {
        const t = await create(
          h.db(),
          "roundtrip",
          "admin",
          null,
          "test",
          null,
        );
        expect(await verify(h.db(), t.token)).toMatchObject({
          ident: t.row.ident,
          scope: "admin",
        });
      }
      expect(await grant_admin(h.db(), "bootstrap")).toBe(true);
      expect(await grant_admin(h.db(), "bootstrap")).toBe(false);
    });
    it("audit failure rolls back page mutation", async () => {
      await h
        .db()
        .query(
          `CREATE FUNCTION test_reject_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test audit failure'; END $$; CREATE TRIGGER test_reject_audit BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION test_reject_audit()`,
        );
      try {
        await expect(
          h.call("/api/v1/pages", "POST", {
            slug: "rollback",
            name: "Rollback",
          }),
        ).rejects.toThrow();
        expect(
          Number(
            await scalar(
              h.db(),
              "SELECT count(*) FROM pages WHERE slug='rollback'",
            ),
          ),
        ).toBe(0);
      } finally {
        await h
          .db()
          .query(
            "DROP TRIGGER test_reject_audit ON audit_log; DROP FUNCTION test_reject_audit()",
          );
      }
    });
  },
);
