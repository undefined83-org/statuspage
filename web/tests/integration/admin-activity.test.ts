import { describe, it, expect } from "vitest";
import { enabled, harness } from "./support";

const id = (n: number) =>
  `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;

describe.skipIf(!enabled)(
  "activity log reader (status-page#32) — PostgreSQL 16",
  () => {
    const h = harness();

    async function seed() {
      const page = await h.page();
      const foreign = await h.page();
      const entity = id(900);
      // Two rows share a timestamp, so the id breaks the tie.
      await h.db().query(
        `INSERT INTO audit_log(id,page_id,actor,action,entity_type,entity_id,before,after,created_at) VALUES
        ($1,$5,'admin:a','create','component',$6,NULL,'{"name":"API"}','2026-01-01T00:00:00.000001Z'),
        ($2,$5,'admin:a','update','component',$6,'{"name":"API"}','{"name":"Api"}','2026-01-02T00:00:00.000002Z'),
        ($3,$5,'admin:b','create','incident',NULL,NULL,'{"title":"Down"}','2026-01-02T00:00:00.000002Z'),
        ($4,$7,'admin:c','create','component',NULL,NULL,'{"name":"Foreign"}','2026-01-03T00:00:00Z')`,
        [id(1), id(2), id(3), id(4), page.id, entity, foreign.id],
      );
      return {
        page,
        foreign,
        entity,
        path: `/api/v1/pages/${page.id}/activity`,
      };
    }

    it("lists the page's own changes newest first, paging by cursor", async () => {
      const { path, entity } = await seed();
      const first = await h.call(`${path}?limit=2`);
      expect(first.status).toBe(200);
      expect(first.headers.get("cache-control")).toBe("no-store");
      expect(await first.json()).toEqual({
        activity: [
          {
            id: id(3),
            actor: "admin:b",
            action: "create",
            entity_type: "incident",
            entity_id: null,
            before: null,
            after: { title: "Down" },
            created_at: "2026-01-02T00:00:00.000002Z",
          },
          {
            id: id(2),
            actor: "admin:a",
            action: "update",
            entity_type: "component",
            entity_id: entity,
            before: { name: "API" },
            after: { name: "Api" },
            created_at: "2026-01-02T00:00:00.000002Z",
          },
        ],
        nextCursor: id(2),
      });
      const next = await (
        await h.call(`${path}?limit=2&cursor=${id(2)}`)
      ).json();
      expect(next.activity.map((r: { id: string }) => r.id)).toEqual([id(1)]);
      expect(next.nextCursor).toBeNull();
    });

    it("pages one row at a time through a tie and through timestamps within a millisecond", async () => {
      const page = await h.page();
      // 14, 15 and 16 share a microsecond, so the id orders them. 12 is 1 µs after
      // 13 in the same millisecond, with the smaller id: a millisecond bound skips 13.
      await h.db().query(
        `INSERT INTO audit_log(id,page_id,actor,action,entity_type,created_at) VALUES
        ($1,$7,'a','x','page','2026-02-01T00:00:00.000100Z'),
        ($2,$7,'a','x','page','2026-02-01T00:00:00.000201Z'),
        ($3,$7,'a','x','page','2026-02-01T00:00:00.000200Z'),
        ($4,$7,'a','x','page','2026-02-01T00:00:00.000500Z'),
        ($5,$7,'a','x','page','2026-02-01T00:00:00.000500Z'),
        ($6,$7,'a','x','page','2026-02-01T00:00:00.000500Z')`,
        [id(11), id(12), id(13), id(14), id(15), id(16), page.id],
      );
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const q: string = cursor ? `&cursor=${cursor}` : "";
        const body: { activity: { id: string }[]; nextCursor: string | null } =
          await (
            await h.call(`/api/v1/pages/${page.id}/activity?limit=1${q}`)
          ).json();
        seen.push(...body.activity.map((r) => r.id));
        cursor = body.nextCursor;
      } while (cursor && seen.length < 10);
      expect(seen).toEqual([id(16), id(15), id(14), id(12), id(13), id(11)]);
    });

    it("refuses a cursor whose entry was deleted", async () => {
      const { path } = await seed();
      const first = await (await h.call(`${path}?limit=1`)).json();
      await h
        .db()
        .query("DELETE FROM audit_log WHERE id=$1", [first.nextCursor]);
      expect(
        (await h.call(`${path}?limit=1&cursor=${first.nextCursor}`)).status,
      ).toBe(400);
    });

    it("filters by entity type and entity id", async () => {
      const { path, entity } = await seed();
      const ids = async (q: string) =>
        (await (await h.call(`${path}?${q}`)).json()).activity.map(
          (r: { id: string }) => r.id,
        );
      expect(await ids("entity_type=component")).toEqual([id(2), id(1)]);
      expect(await ids(`entity_id=${entity}`)).toEqual([id(2), id(1)]);
      expect(await ids("entity_type=incident")).toEqual([id(3)]);
      expect(await ids(`entity_type=incident&entity_id=${entity}`)).toEqual([]);
    });

    it("refuses bad parameters, a cursor from another page, and callers without admin rights", async () => {
      const { path, foreign } = await seed();
      for (const q of [
        "limit=0",
        "limit=101",
        "limit=x",
        "cursor=nope",
        `cursor=${id(4)}`,
        "entity_type=Bad-Type",
        "entity_id=1",
      ])
        expect((await h.call(`${path}?${q}`)).status, q).toBe(400);
      expect((await h.call(`/api/v1/pages/${id(999)}/activity`)).status).toBe(
        404,
      );
      expect(
        (
          await h.call(path, "GET", undefined, {
            authorization: "Bearer wrong",
          })
        ).status,
      ).toBe(401);
      expect((await h.call(path, "POST", {})).status).toBe(405);
      // The foreign page still reads its own row.
      const own = await (
        await h.call(`/api/v1/pages/${foreign.id}/activity`)
      ).json();
      expect(own.activity.map((r: { id: string }) => r.id)).toEqual([id(4)]);
    });

    it("records what the admin API changes", async () => {
      const page = await h.page();
      const created = await h.call(
        `/api/v1/pages/${page.id}/components`,
        "POST",
        { name: "Queue" },
      );
      expect(created.status).toBe(201);
      const component = (await created.json()).id;
      const body = await (
        await h.call(`/api/v1/pages/${page.id}/activity?entity_id=${component}`)
      ).json();
      expect(body.activity).toHaveLength(1);
      expect(body.activity[0]).toMatchObject({
        action: "create",
        entity_type: "component",
        entity_id: component,
      });
    });
  },
);
