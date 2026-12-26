import { describe, it, expect, vi } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { enabled, harness, scalar } from "./support";
import { admin } from "../../src/lib/server/admin";
import { oidc } from "../../src/lib/server/oidc";
import { staticRoute } from "../../src/lib/server/static";
import { subscribe } from "../../src/lib/server/subscribe";
import { sign, set_cookie } from "../../src/lib/server/session";
const cookie = (epoch: number) =>
  set_cookie(
    sign(
      { sub: "operator", epoch, exp: Math.floor(Date.now() / 1000) + 3600 },
      Buffer.alloc(32, 3),
    ),
  );
describe.skipIf(!enabled)(
  "api/tests/oidc_logout.rs, admin_ui.rs and notification routes — PostgreSQL 16",
  () => {
    const h = harness();
    it("current cookie bumps epoch, stale cookie does not, and both cookies are cleared", async () => {
      for (const [key, value] of Object.entries({
        ISSUER: "https://gitlab.example",
        CLIENT_ID: "test",
        CLIENT_SECRET: "test-secret",
        REDIRECT_URI: "https://status.example/auth/callback",
      }))
        vi.stubEnv("STATUS_PAGE_OIDC_" + key, value);
      await h
        .db()
        .query(
          "INSERT INTO admin_users(user_id,is_admin) VALUES('operator',true)",
        );
      for (const epoch of [0, 0, 1]) {
        const before = await scalar(
          h.db(),
          "SELECT session_epoch FROM admin_users WHERE user_id='operator'",
        );
        const r = (await oidc(
          h.db(),
          new Request("https://status.example/auth/logout", {
            method: "POST",
            headers: {
              cookie: cookie(epoch),
              origin: "https://status.example",
            },
          }),
        ))!;
        expect(r.status).toBe(204);
        expect(r.headers.getSetCookie()).toHaveLength(2);
        expect(
          r.headers.getSetCookie().every((c) => c.includes("Max-Age=0")),
        ).toBe(true);
        expect(
          await scalar(
            h.db(),
            "SELECT session_epoch FROM admin_users WHERE user_id='operator'",
          ),
        ).toBe(before + (epoch === before ? 1 : 0));
      }
    });
    it("admin serves SPA only to live admins, non-admin is 403 and stale/forged cookies redirect", async () => {
      const dir = await mkdtemp(join(tmpdir(), "web-admin-test-"));
      await writeFile(join(dir, "index.html"), "<!doctype html>admin-test");
      vi.stubEnv("ADMIN_DIR", dir);
      try {
        for (const path of [
          "/admin",
          "/admin/",
          "/admin/incidents?state=open",
          "/admin/_app/file.js",
        ]) {
          const r = (await staticRoute(
            h.db(),
            new Request("https://status.example" + path),
          ))!;
          expect(r.status).toBe(302);
          expect(
            new URL(
              r.headers.get("location")!,
              "https://status.example",
            ).searchParams.get("return_to"),
          ).toBe(path);
        }
        await h
          .db()
          .query(
            "INSERT INTO admin_users(user_id,is_admin) VALUES('operator',true)",
          );
        const req = (value: string) =>
          new Request("https://status.example/admin/incidents", {
            headers: { cookie: value },
          });
        const allowed = (await staticRoute(h.db(), req(cookie(0))))!;
        expect(allowed.status).toBe(200);
        expect(await allowed.text()).toContain("admin-test");
        await h
          .db()
          .query(
            "UPDATE admin_users SET is_admin=false WHERE user_id='operator'",
          );
        expect((await staticRoute(h.db(), req(cookie(0))))!.status).toBe(403);
        await h
          .db()
          .query(
            "UPDATE admin_users SET is_admin=true,session_epoch=1 WHERE user_id='operator'",
          );
        expect((await staticRoute(h.db(), req(cookie(0))))!.status).toBe(302);
        expect(
          (await staticRoute(h.db(), req("__Host-sp_session=forged")))!.status,
        ).toBe(302);
      } finally {
        await rm(dir, { recursive: true });
      }
    });
    it("subscribe is non-enumerating; GET confirmation is inert, confirmation is single-use and unsubscribe is idempotent", async () => {
      const p = await h.page(),
        req = (path: string, method = "GET", payload?: unknown) =>
          new Request("https://status.example" + path, {
            method,
            headers:
              payload === undefined
                ? {}
                : { "content-type": "application/json" },
            ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
          });
      let response;
      for (let i = 0; i < 2; i++) {
        const r = (await subscribe(
          h.db(),
          req("/api/v1/subscribe", "POST", {
            page: p.slug,
            email: "  ISOLATED@example.test  ",
          }),
        ))!;
        expect(r.status).toBe(202);
        const current = await r.json();
        if (response) expect(current).toEqual(response);
        response = current;
      }
      expect(
        Number(
          await scalar(h.db(), "SELECT count(*) FROM notification_outbox"),
        ),
      ).toBe(1);
      const confirm = "spc_" + "a".repeat(43),
        unsub = "spu_" + "b".repeat(43),
        hash = (s: string) => createHash("sha256").update(s).digest("hex");
      const sub = (
        await h
          .db()
          .query(
            "UPDATE subscribers SET confirm_token_hash=$2,unsubscribe_token_hash=$3 WHERE page_id=$1 RETURNING id",
            [p.id, hash(confirm), hash(unsub)],
          )
      ).rows[0].id;
      const confirmPath = "/api/v1/subscribe/confirm/" + confirm,
        unsubPath = "/api/v1/subscribe/unsubscribe/" + unsub;
      expect((await subscribe(h.db(), req(confirmPath)))!.status).toBe(200);
      expect(
        await scalar(h.db(), "SELECT state FROM subscribers WHERE id=$1", [
          sub,
        ]),
      ).toBe("pending");
      expect((await subscribe(h.db(), req(confirmPath, "POST")))!.status).toBe(
        200,
      );
      expect((await subscribe(h.db(), req(confirmPath, "POST")))!.status).toBe(
        404,
      );
      expect((await subscribe(h.db(), req(unsubPath)))!.status).toBe(200);
      expect(
        await scalar(h.db(), "SELECT state FROM subscribers WHERE id=$1", [
          sub,
        ]),
      ).toBe("confirmed");
      for (let i = 0; i < 2; i++)
        expect((await subscribe(h.db(), req(unsubPath, "POST")))!.status).toBe(
          200,
        );
      expect(
        await scalar(h.db(), "SELECT state FROM subscribers WHERE id=$1", [
          sub,
        ]),
      ).toBe("unsubscribed");
      expect(
        Number(
          await scalar(
            h.db(),
            "SELECT count(*) FROM audit_log WHERE action='unsubscribe'",
          ),
        ),
      ).toBe(1);
      expect(
        Number(
          await scalar(
            h.db(),
            "SELECT count(*) FROM notification_outbox WHERE state='pending'",
          ),
        ),
      ).toBe(0);
    });
    it.each([undefined, "application/json", "application/octet-stream"])(
      "notification cookie writes reject cross-origin content type %s and allow same-origin",
      async (contentType) => {
        await h
          .db()
          .query(
            "INSERT INTO admin_users(user_id,is_admin) VALUES('operator',true)",
          );
        const p = await h.page();
        const sub = (
          await h
            .db()
            .query(
              "INSERT INTO subscribers(page_id,email,state,verified_at) VALUES($1,'csrf@example.test','confirmed',now()) RETURNING id",
              [p.id],
            )
        ).rows[0].id;
        const id = (
          await h
            .db()
            .query(
              "INSERT INTO notification_outbox(page_id,subscriber_id,kind,event_key,state) VALUES($1,$2,'verify','csrf','failed') RETURNING id",
              [p.id, sub],
            )
        ).rows[0].id;
        const call = (action: string, origin: string) =>
          admin(
            h.db(),
            new Request(
              `https://status.example/api/v1/notifications/${id}/${action}`,
              {
                method: "POST",
                headers: {
                  cookie: cookie(0),
                  origin,
                  ...(contentType ? { "content-type": contentType } : {}),
                },
                ...(contentType ? { body: "{}" } : {}),
              },
            ),
          );
        for (const action of ["retry", "cancel"]) {
          await expect(
            call(action, "https://evil.example"),
          ).rejects.toMatchObject({ status: 403 });
          await expect(call(action, "null")).rejects.toMatchObject({
            status: 403,
          });
        }
        expect(
          await scalar(
            h.db(),
            "SELECT state FROM notification_outbox WHERE id=$1",
            [id],
          ),
        ).toBe("failed");
        expect(
          Number(await scalar(h.db(), "SELECT count(*) FROM audit_log")),
        ).toBe(0);
        expect((await call("retry", "https://status.example"))!.status).toBe(
          200,
        );
        expect((await call("cancel", "https://status.example"))!.status).toBe(
          200,
        );
      },
    );
    it("operator notification retry/cancel is atomic, audited and never returns recipient addresses", async () => {
      const p = await h.page(),
        sub = (
          await h
            .db()
            .query(
              "INSERT INTO subscribers(page_id,email,state,verified_at) VALUES($1,'private@example.test','confirmed',now()) RETURNING id",
              [p.id],
            )
        ).rows[0].id;
      const id = (
        await h
          .db()
          .query(
            "INSERT INTO notification_outbox(page_id,subscriber_id,kind,event_key,state,last_error) VALUES($1,$2,'verify','test','failed','smtp-unavailable') RETURNING id",
            [p.id, sub],
          )
      ).rows[0].id;
      const listing = await (
        await h.call(`/api/v1/pages/${p.id}/notifications`)
      ).json();
      expect(JSON.stringify(listing)).not.toContain("private@example.test");
      expect(listing.counts.failed).toBe(1);
      expect(listing.subscribers.confirmed).toBe(1);
      expect(
        (await h.call(`/api/v1/notifications/${id}/retry`, "POST")).status,
      ).toBe(200);
      expect(
        (await h.call(`/api/v1/notifications/${id}/retry`, "POST")).status,
      ).toBe(409);
      const cancel = await h.call(`/api/v1/notifications/${id}/cancel`, "POST");
      expect(await cancel.json()).toEqual({ id, state: "cancelled" });
      expect(
        Number(
          await scalar(
            h.db(),
            "SELECT count(*) FROM audit_log WHERE entity_type='notification'",
          ),
        ),
      ).toBe(2);
    });
    it("series mails once on announce, schedule change and end, never a text-only edit or read", async () => {
      const p = await h.page(),
        sub = (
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
      const window = {
          title: "Nightly",
          body: "Original",
          scheduled_start: "2026-09-01T02:00:00Z",
          scheduled_end: "2026-09-01T02:45:00Z",
          rrule: "FREQ=DAILY",
        },
        r = await h.call(`/api/v1/pages/${p.id}/maintenances`, "POST", window),
        id = (await r.json()).id;
      const count = async () =>
        Number(
          await scalar(h.db(), "SELECT count(*) FROM notification_outbox"),
        );
      expect(await count()).toBe(1);
      await h.call(`/api/v1/maintenances/${id}`, "PATCH", {
        ...window,
        body: "Text edit",
        status: "scheduled",
      });
      await h.view(p.slug);
      expect(await count()).toBe(1);
      const changed = { ...window, scheduled_end: "2026-09-01T03:00:00Z" };
      await h.call(`/api/v1/maintenances/${id}`, "PATCH", {
        ...changed,
        status: "scheduled",
      });
      expect(await count()).toBe(2);
      await h.call(`/api/v1/maintenances/${id}`, "PATCH", {
        ...changed,
        status: "completed",
      });
      expect(await count()).toBe(3);
      const payloads = (
        await h.db().query("SELECT payload FROM notification_outbox")
      ).rows.map((r) => r.payload);
      expect(payloads[0].recurrence).toBe("Daily at 02:00 UTC for 45 min");
    });
  },
);
