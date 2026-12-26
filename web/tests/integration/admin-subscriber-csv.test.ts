import { describe, it, expect } from "vitest";
import { requestSubscription } from "@status-page/core/subscriptions";
import { verifyEventKey } from "@status-page/core/notify";
import { checkContract, enabled, harness } from "./support";
import { admin } from "../../src/lib/server/admin";
import { HttpError, text } from "../../src/lib/server/http";
import { parseCsv } from "../../src/lib/server/subscriber-csv";

describe.skipIf(!enabled)(
  "subscriber CSV export and import (status-page#32) — PostgreSQL 16",
  () => {
    const h = harness();

    async function csv(path: string, body: string, type = "text/csv") {
      const request = new Request("https://status.example" + path, {
        method: "POST",
        headers: {
          authorization: "Bearer test-admin-token-secret",
          "content-type": type,
        },
        body,
      });
      try {
        const response = (await admin(h.db(), request)) ?? text("", 404);
        await checkContract("POST", path, response, type.startsWith("text/csv") ? body : undefined);
        return response;
      } catch (e) {
        if (e instanceof HttpError) return text(e.message, e.status);
        throw e;
      }
    }
    const roster = async (page: string) =>
      (
        await h
          .db()
          .query(
            "SELECT email,state,pending_subscription FROM subscribers WHERE page_id=$1 ORDER BY email",
            [page],
          )
      ).rows;

    it("parses quoted fields, CRLF, a BOM and blank lines", () => {
      expect(
        parseCsv('﻿email,note\r\na@x.test,"one, ""two""\nthree"\r\n\r\nb@x.test,\n'),
      ).toEqual([
        { line: 1, fields: ["email", "note"] },
        { line: 2, fields: ["a@x.test", 'one, "two"\nthree'] },
        { line: 5, fields: ["b@x.test", ""] },
      ]);
      // Empty fields are records; only empty lines are skipped.
      expect(parseCsv('email\n,\n""\r\r"a"')).toEqual([
        { line: 1, fields: ["email"] },
        { line: 2, fields: ["", ""] },
        { line: 3, fields: [""] },
        { line: 5, fields: ["a"] },
      ]);
      expect(() => parseCsv('email\n"a"@x.test\n')).toThrow("unexpected text after a quoted field on line 2");
      expect(() => parseCsv('email\nok\n"a\nb')).toThrow("unterminated quoted field starting on line 3");
    });

    it("invites only new addresses, with the public form's confirmation mail", async () => {
      const page = await h.page();
      await h
        .db()
        .query(
          `INSERT INTO subscribers(page_id,email,state,verified_at) VALUES ($1,'kept@x.test','confirmed',now()),
           ($1,'left@x.test','unsubscribed',NULL)`,
          [page.id],
        );
      await h
        .db()
        .query(
          `INSERT INTO subscribers(page_id,email,pending_subscription,confirm_issued_at,confirm_token_hash)
           VALUES ($1,'waiting@x.test','{"type":"incident","component_ids":[]}','2026-01-01T00:00:00Z','hash')`,
          [page.id],
        );
      const res = await csv(
        `/api/v1/pages/${page.id}/subscribers/import`,
        "Name,EMAIL\nAda,New@X.test\nBob,kept@x.test\nCy,left@x.test\nAda again,new@x.test\nDi,'+plus@x.test\nEd,waiting@x.test\n",
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ invited: 2, existing: 3 });
      expect(await roster(page.id)).toEqual([
        { email: "+plus@x.test", state: "pending", pending_subscription: { type: "page", component_ids: [] } },
        { email: "kept@x.test", state: "confirmed", pending_subscription: null },
        { email: "left@x.test", state: "unsubscribed", pending_subscription: null },
        { email: "new@x.test", state: "pending", pending_subscription: { type: "page", component_ids: [] } },
        { email: "waiting@x.test", state: "pending", pending_subscription: { type: "incident", component_ids: [] } },
      ]);
      expect(
        (await h.db().query("SELECT confirm_token_hash, confirm_issued_at='2026-01-01T00:00:00Z' AS at FROM subscribers WHERE email='waiting@x.test'"))
          .rows[0],
      ).toEqual({ confirm_token_hash: "hash", at: true });

      // Same outbox row and subscriber fields as a public subscribe.
      await requestSubscription(h.db(), page.slug, "form@x.test", { type: "page" });
      const mail = (
        await h.db().query(
          `SELECT s.email,o.kind,o.channel,o.state,o.payload,o.event_key ~ '^\\d+$' AS key_ok,
                  s.confirm_issued_at IS NOT NULL AS issued, s.confirm_token_hash IS NULL AS no_token
           FROM notification_outbox o JOIN subscribers s ON s.id=o.subscriber_id
           WHERE o.page_id=$1 ORDER BY s.email`,
          [page.id],
        )
      ).rows;
      expect(mail.map((m) => m.email)).toEqual(["+plus@x.test", "form@x.test", "new@x.test"]);
      // The worker accepts a verify row only when its key is derived from the
      // subscriber's own issuance time, to the microsecond.
      const keys = (
        await h.db().query(
          `SELECT o.event_key, s.confirm_issued_at::text AS at FROM notification_outbox o
           JOIN subscribers s ON s.id=o.subscriber_id WHERE o.page_id=$1`,
          [page.id],
        )
      ).rows;
      expect(keys).toHaveLength(3);
      for (const k of keys) expect(k.event_key).toBe(verifyEventKey(k.at));
      const { email: _e, ...form } = mail[1];
      for (const m of [mail[0], mail[2]]) {
        const { email: _m, ...rest } = m;
        expect(rest).toEqual(form);
      }

      const audit = (
        await h.db().query("SELECT action,entity_type,entity_id,after FROM audit_log WHERE page_id=$1", [page.id])
      ).rows;
      expect(audit).toEqual([
        { action: "import", entity_type: "subscriber", entity_id: null, after: { invited: 2, existing: 3 } },
      ]);
    });

    it("imports nothing when any row is invalid, and refuses bad files", async () => {
      const page = await h.page();
      const path = `/api/v1/pages/${page.id}/subscribers/import`;
      const empty = await csv(path, "email,note\nok@x.test,\n,\n");
      expect(empty.status).toBe(400);
      expect(await empty.text()).toBe("invalid email address on line 3");
      const bad = await csv(path, "email\nok@x.test\nnot-an-address\n\nalso bad\n");
      expect(bad.status).toBe(400);
      expect(await bad.text()).toBe("invalid email address on line 3, 5");
      expect(await roster(page.id)).toEqual([]);
      expect((await csv(path, "name\nok@x.test\n")).status).toBe(400);
      expect((await csv(path, 'email\n"ok@x.test\n')).status).toBe(400);
      expect((await csv(path, "email\nok@x.test\n", "application/json")).status).toBe(415);
      expect((await csv(path, "email\n" + "a@x.test\n".repeat(1001))).status).toBe(400);
      expect((await csv(path, "email\n" + "x".repeat(512 * 1024))).status).toBe(413);
      expect((await csv(`/api/v1/pages/00000000-0000-0000-0000-000000000999/subscribers/import`, "email\na@x.test\n")).status).toBe(404);
      expect((await h.call(path)).status).toBe(405);
      expect(await roster(page.id)).toEqual([]);
    });

    it("exports the roster as CSV that imports back", async () => {
      const page = await h.page();
      await h.db().query(
        `INSERT INTO subscribers(id,page_id,email,state,verified_at,created_at) VALUES
         ('00000000-0000-0000-0000-000000000001',$1,'a@x.test','confirmed',now(),'2026-01-01T00:00:00.000001Z'),
         ('00000000-0000-0000-0000-000000000002',$1,'=cmd@x.test','pending',NULL,'2026-01-02T00:00:00Z'),
         ('00000000-0000-0000-0000-000000000003',$1,'''=q@x.test','pending',NULL,'2026-01-03T00:00:00Z')`,
        [page.id],
      );
      await h.db().query(
        "INSERT INTO subscriptions(page_id,subscriber_id,component_id) VALUES($1,'00000000-0000-0000-0000-000000000001',NULL)",
        [page.id],
      );
      const res = await h.call(`/api/v1/pages/${page.id}/subscribers/export`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("content-disposition")).toBe(`attachment; filename="subscribers-${page.slug}.csv"`);
      const body = await res.text();
      expect(body).toBe(
        "id,email,state,scope,created_at\r\n" +
          "00000000-0000-0000-0000-000000000001,a@x.test,confirmed,page,2026-01-01T00:00:00.000001Z\r\n" +
          "00000000-0000-0000-0000-000000000002,'=cmd@x.test,pending,,2026-01-02T00:00:00.000000Z\r\n" +
          "00000000-0000-0000-0000-000000000003,''=q@x.test,pending,,2026-01-03T00:00:00.000000Z\r\n",
      );
      const confirmed = await (await h.call(`/api/v1/pages/${page.id}/subscribers/export?state=confirmed`)).text();
      expect(confirmed.trim().split("\r\n")).toHaveLength(2);
      expect((await h.call(`/api/v1/pages/${page.id}/subscribers/export?state=nope`)).status).toBe(400);

      const other = await h.page();
      const back = await csv(`/api/v1/pages/${other.id}/subscribers/import`, body);
      expect(await back.json()).toEqual({ invited: 3, existing: 0 });
      expect((await roster(other.id)).map((r) => r.email).sort()).toEqual(["'=q@x.test", "=cmd@x.test", "a@x.test"]);
    });

    it("pages the export past one batch", async () => {
      const page = await h.page();
      await h.db().query(
        "INSERT INTO subscribers(page_id,email) SELECT $1, 'u'||g||'@x.test' FROM generate_series(1,2001) g",
        [page.id],
      );
      const lines = (await (await h.call(`/api/v1/pages/${page.id}/subscribers/export`)).text()).trim().split("\r\n");
      expect(lines).toHaveLength(2002);
      expect(new Set(lines).size).toBe(2002);
    });
  },
);
