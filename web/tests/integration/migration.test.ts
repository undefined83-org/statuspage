import { describe, it, expect } from "vitest";
import { run_migrations, revert_migrations } from "@status-page/core/migrate";
import { enabled, harness, scalar } from "./support";
describe.skipIf(!enabled)(
  "0010 populated rollback and modification tracking — PostgreSQL 16",
  () => {
    const h = harness();
    it("all write paths advance modification time while reads preserve it", async () => {
      const p = await h.page(),
        c = await h.component(p.id),
        t = await h.token(p.id),
        first = await (
          await h.nextao(
            p.id,
            t.token,
            "/incidents",
            "POST",
            {
              title: "Incident",
              body: "Initial",
              deliver_notifications: false,
            },
            "first",
          )
        ).json(),
        id = first.incident.id;
      const stamp = () =>
        scalar(h.db(), "SELECT updated_at::text FROM incidents WHERE id=$1", [
          id,
        ]);
      let previous = await stamp();
      await h.view(p.slug);
      await h.nextao(p.id, t.token, `/incidents/${id}`);
      expect(await stamp()).toBe(previous);
      for (const sql of [
        "UPDATE incidents SET impact='critical' WHERE id=$1",
        `INSERT INTO incident_components(incident_id,page_id,component_id) SELECT id,page_id,'${c}'::uuid FROM incidents WHERE id=$1`,
        `INSERT INTO incident_updates(incident_id,page_id,status,body) SELECT id,page_id,'monitoring','External timeline' FROM incidents WHERE id=$1`,
        `DELETE FROM incident_components WHERE incident_id=$1`,
      ]) {
        await h.db().query(sql, [id]);
        const current = await stamp();
        expect(current > previous).toBe(true);
        previous = current;
      }
    });
    it("rollback preserves native UUIDs, timelines and audits, archives new metadata and revokes writer credentials", async () => {
      const p = await h.page(),
        reporter = { agentId: "agent", name: "SRE" },
        t = await h.token(p.id, "incident:write", reporter),
        first = await (
          await h.nextao(
            p.id,
            t.token,
            "/incidents",
            "POST",
            {
              title: "Incident",
              body: "Initial",
              deliver_notifications: false,
            },
            "first",
          )
        ).json();
      const audits = (
        await h.db().query("SELECT id FROM audit_log ORDER BY id")
      ).rows.map((r) => r.id);
      await revert_migrations(h.db(), 9);
      try {
        expect(
          await scalar(h.db(), "SELECT id FROM incidents WHERE id=$1", [
            first.incident.id,
          ]),
        ).toBe(first.incident.id);
        expect(
          await scalar(
            h.db(),
            "SELECT id FROM incident_updates WHERE incident_id=$1",
            [first.incident.id],
          ),
        ).toBe(first.incident.updates[0].id);
        const remaining = (
          await h.db().query("SELECT id FROM audit_log")
        ).rows.map((r) => r.id);
        expect(remaining).toEqual(expect.arrayContaining(audits));
        const metadata = (
          await h
            .db()
            .query(
              "SELECT entity_type,before FROM audit_log WHERE actor='migration:0010-down' AND action='archive_metadata'",
            )
        ).rows;
        expect(
          metadata.find((r) => r.entity_type === "incident")?.before.reporter,
        ).toEqual(reporter);
        expect(
          metadata.find((r) => r.entity_type === "incident_api_idempotency")
            ?.before.response,
        ).toEqual(first);
        const row = (
          await h
            .db()
            .query("SELECT scope,revoked_at FROM api_tokens WHERE id=$1", [
              t.row.id,
            ])
        ).rows[0];
        expect(row.scope).toBe("read");
        expect(row.revoked_at).not.toBeNull();
        expect(
          await scalar(
            h.db(),
            "SELECT to_regclass('incident_api_idempotency')",
          ),
        ).toBeNull();
      } finally {
        await run_migrations(h.db());
      }
      expect((await h.nextao(p.id, t.token)).status).toBe(401);
    });
  },
);
