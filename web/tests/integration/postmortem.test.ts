import { afterAll, describe, it, expect, vi } from "vitest";
import { run_migrations, revert_migrations } from "@status-page/core/migrate";
import { load_incident } from "../../src/lib/server/pages";
import { closeDatabase } from "../../src/lib/server/db";
import { enabled, harness, scalar } from "./support";
// status-page#32: postmortems are drafted, published after resolution, and only
// the published text reaches the public page.
describe.skipIf(!enabled)("incident postmortems (status-page#32)", () => {
  const h = harness();
  async function incident(status = "resolved") {
    const p = await h.page();
    const r = await h.call(`/api/v1/pages/${p.id}/incidents`, "POST", {
      title: "Checkout errors",
      body: "Investigating.",
      status,
    });
    expect(r.status).toBe(201);
    return { p, id: (await r.json()).id as string };
  }
  const pm = (id: string, suffix = "") => `/api/v1/incidents/${id}/postmortem${suffix}`;
  afterAll(() => closeDatabase());
  const shown = async (slug: string, id: string) => {
    vi.stubEnv("DATABASE_URL", h.db().options.connectionString!);
    return (await load_incident(slug, id)).postmortem;
  };
  const audit = (id: string) =>
    h
      .db()
      .query(
        "SELECT action FROM audit_log WHERE entity_id=$1 AND action LIKE 'postmortem_%' ORDER BY created_at",
        [id],
      )
      .then((r) => r.rows.map((x) => x.action));

  it("a draft stays private; publishing shows it; edits stay published; unpublish and delete take it down", async () => {
    const { p, id } = await incident();
    expect((await h.call(pm(id, "/publish"), "POST")).status).toBe(404);
    const saved = await h.call(pm(id), "PUT", { body: "  Root cause: a bad deploy.  " });
    expect(saved.status).toBe(200);
    const draft = await saved.json();
    expect(draft).toMatchObject({
      id,
      postmortem_body: "Root cause: a bad deploy.",
      postmortem_published_at: null,
    });
    expect(Number.isFinite(Date.parse(draft.postmortem_updated_at))).toBe(true);
    expect(await shown(p.slug, id)).toBeNull();

    const published = await (await h.call(pm(id, "/publish"), "POST")).json();
    expect(Number.isFinite(Date.parse(published.postmortem_published_at))).toBe(true);
    expect(await shown(p.slug, id)).toMatchObject({ body: "Root cause: a bad deploy." });
    // Publishing again keeps the first publication time.
    const again = await (await h.call(pm(id, "/publish"), "POST")).json();
    expect(again.postmortem_published_at).toBe(published.postmortem_published_at);

    const edited = await (
      await h.call(pm(id), "PUT", { body: "Root cause: a bad deploy. Fixed in v2." })
    ).json();
    expect(edited.postmortem_published_at).toBe(published.postmortem_published_at);
    expect((await shown(p.slug, id))?.body).toBe("Root cause: a bad deploy. Fixed in v2.");

    const reverted = await (await h.call(pm(id, "/unpublish"), "POST")).json();
    expect(reverted).toMatchObject({
      postmortem_body: "Root cause: a bad deploy. Fixed in v2.",
      postmortem_published_at: null,
    });
    expect(await shown(p.slug, id)).toBeNull();

    expect((await h.call(pm(id), "DELETE")).status).toBe(200);
    expect(
      await scalar(h.db(), "SELECT postmortem_body FROM incidents WHERE id=$1", [id]),
    ).toBeNull();
    expect((await h.call(pm(id), "DELETE")).status).toBe(404);
    expect(await audit(id)).toEqual([
      "postmortem_save",
      "postmortem_publish",
      "postmortem_publish",
      "postmortem_save",
      "postmortem_unpublish",
      "postmortem_delete",
    ]);
  });

  it("the incident API returns the draft to its readers", async () => {
    const { p, id } = await incident();
    await h.call(pm(id), "PUT", { body: "Draft." });
    const t = await h.token(p.id, "read");
    const detail = await (await h.nextao(p.id, t.token, `/incidents/${id}`)).json();
    expect(detail.incident).toMatchObject({
      postmortem_body: "Draft.",
      postmortem_published_at: null,
    });
  });

  it("refuses publishing an open incident, blank or oversized bodies, withdrawn incidents, wrong methods and no admin", async () => {
    const { id } = await incident("investigating");
    await h.call(pm(id), "PUT", { body: "Early notes." });
    const open = await h.call(pm(id, "/publish"), "POST");
    expect(open.status).toBe(409);
    for (const body of ["   ", "x".repeat(50_001), "a\0b", "lone \ud800", 7, null])
      expect([400, 422]).toContain((await h.call(pm(id), "PUT", { body })).status);
    expect((await h.call(pm(id), "PUT", {})).status).toBe(422);
    expect((await h.call(pm(id), "POST")).status).toBe(405);
    expect((await h.call(pm(id, "/publish"), "PUT")).status).toBe(405);
    expect(
      (await h.call(pm(id), "PUT", { body: "x" }, { authorization: "Bearer wrong" })).status,
    ).toBe(401);
    expect(
      (await h.call(pm("00000000-0000-4000-8000-000000000000"), "PUT", { body: "x" })).status,
    ).toBe(404);
    const w = await h.call(`/api/v1/incidents/${id}/withdraw`, "POST", { reason: "Not real" });
    expect(w.status).toBe(200);
    expect((await h.call(pm(id), "PUT", { body: "More." })).status).toBe(409);
  });

  it("a draft leaves the public modification time alone; publishing advances it", async () => {
    const { id } = await incident();
    const stamp = () => scalar(h.db(), "SELECT updated_at::text FROM incidents WHERE id=$1", [id]);
    const start = await stamp();
    await h.call(pm(id), "PUT", { body: "Draft." });
    await h.call(pm(id), "PUT", { body: "Draft 2." });
    expect(await stamp()).toBe(start);
    await h.call(pm(id, "/publish"), "POST");
    expect(await stamp()).not.toBe(start);
  });

  it("the monitoring role cannot read postmortems", async () => {
    const can = (column: string) =>
      scalar(h.db(), "SELECT has_column_privilege('pg_monitor','incidents',$1,'SELECT')", [column]);
    expect(await can("postmortem_body")).toBe(false);
    expect(await can("title")).toBe(false);
    for (const column of ["id", "impact", "started_at", "resolved_at", "withdrawn_at"])
      expect(await can(column)).toBe(true);
  });

  it("a withdrawn incident never shows its postmortem", async () => {
    const { p, id } = await incident();
    await h.call(pm(id), "PUT", { body: "Published then withdrawn." });
    await h.call(pm(id, "/publish"), "POST");
    await h.db().query(
      "UPDATE incidents SET withdrawn_at=now(),withdrawn_by='t',withdrawn_reason='r' WHERE id=$1",
      [id],
    );
    expect(await shown(p.slug, id)).toBeNull();
  });

  it("0025 reverts only while no postmortem exists", async () => {
    const { id } = await incident();
    await h.call(pm(id), "PUT", { body: "Keep me." });
    await expect(revert_migrations(h.db(), 24)).rejects.toMatchObject({
      cause: expect.objectContaining({ message: expect.stringMatching(/cannot revert 0025/) }),
    });
    await h.call(pm(id), "DELETE");
    await revert_migrations(h.db(), 24);
    expect(
      Number(
        await scalar(
          h.db(),
          "SELECT count(*) FROM information_schema.columns WHERE table_name='incidents' AND column_name LIKE 'postmortem%'",
        ),
      ),
    ).toBe(0);
    await run_migrations(h.db());
  });
});
