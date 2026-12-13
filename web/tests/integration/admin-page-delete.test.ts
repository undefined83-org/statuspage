import { describe, expect, it, vi } from "vitest";
import { PageDeletion } from "../../src/lib/contract/schemas";
import { enabled, harness, scalar } from "./support";

describe.skipIf(!enabled)("page deletion — PostgreSQL 16", () => {
  const h = harness();

  it("needs the admin gate", async () => {
    const page = await h.page();
    const path = `/api/v1/pages/${page.id}?confirm=${page.slug}`;
    expect((await h.call(path, "DELETE", undefined, {})).status).toBe(401);
    for (const t of [await h.token(page.id), await h.token(null, "read")])
      expect((await h.call(path, "DELETE", undefined, { authorization: `Bearer ${t.token}` })).status).toBe(401);
    expect((await h.call(`/api/v1/pages/${page.id}`, "PUT")).headers.get("allow")).toBe("GET,HEAD,PATCH,DELETE");
    expect(await scalar(h.db(), "SELECT count(*)::int FROM pages WHERE id=$1", [page.id])).toBe(1);
  });

  it("deletes the page and everything on it, and keeps a record", async () => {
    const page = await h.page();
    const keep = await h.page();
    const component = await h.component(page.id);
    await h.observe(page.id, component, await h.source(page.id, component), new Date());
    const keepComponent = await h.component(keep.id);
    expect((await h.call(`/api/v1/pages/${page.id}/incidents`, "POST", { title: "Down", body: "Down." })).status).toBe(201);
    await h.token(page.id);

    const res = await h.call(`/api/v1/pages/${page.id}?confirm=${page.slug}`, "DELETE");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const deleted = await res.json();
    expect(PageDeletion.parse(deleted)).toMatchObject({
      page_id: page.id,
      slug: page.slug,
      deleted_by: "token:service",
      removed: { components: 1, incidents: 1, api_tokens: 1, maintenances: 0 },
    });
    expect(deleted.removed.audit_entries).toBeGreaterThan(0);

    const db = h.db();
    expect(await scalar(db, "SELECT count(*)::int FROM pages WHERE id=$1", [page.id])).toBe(0);
    for (const table of ["components", "incidents", "component_checks_history", "audit_log", "api_tokens"])
      expect(await scalar(db, `SELECT count(*)::int FROM ${table} WHERE page_id=$1`, [page.id])).toBe(0);
    const record = (await db.query("SELECT slug,deleted_by,removed FROM page_deletions WHERE page_id=$1", [page.id])).rows[0];
    expect(record).toEqual({ slug: page.slug, deleted_by: "token:service", removed: deleted.removed });
    // Another page is untouched.
    expect(await scalar(db, "SELECT count(*)::int FROM components WHERE id=$1", [keepComponent])).toBe(1);

    expect((await h.call(`/api/v1/pages/${page.id}`)).status).toBe(404);
    expect((await h.call(`/api/v1/pages/${page.id}?confirm=${page.slug}`, "DELETE")).status).toBe(404);
  });

  it("refuses without the slug as confirmation", async () => {
    const page = await h.page();
    for (const q of ["", "?confirm=", `?confirm=${page.slug}x`, `?confirm=${page.slug.toUpperCase()}`])
      expect((await h.call(`/api/v1/pages/${page.id}${q}`, "DELETE")).status).toBe(400);
    expect((await h.call("/api/v1/pages/not-a-uuid?confirm=x", "DELETE")).status).toBe(400);
    expect(await scalar(h.db(), "SELECT count(*)::int FROM pages WHERE id=$1", [page.id])).toBe(1);
  });

  it("refuses the page served at the bare host", async () => {
    const page = await h.page();
    vi.stubEnv("STATUS_PAGE_ROOT_SLUG", page.slug);
    const res = await h.call(`/api/v1/pages/${page.id}?confirm=${page.slug}`, "DELETE");
    vi.stubEnv("STATUS_PAGE_ROOT_SLUG", "");
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("page_is_root");
    expect(await scalar(h.db(), "SELECT count(*)::int FROM pages WHERE id=$1", [page.id])).toBe(1);
    expect(await scalar(h.db(), "SELECT count(*)::int FROM page_deletions WHERE page_id=$1", [page.id])).toBe(0);
  });

  it("deletes once when two requests race", async () => {
    const page = await h.page();
    await h.component(page.id);
    const results = await Promise.all(
      Array.from({ length: 4 }, () => h.call(`/api/v1/pages/${page.id}?confirm=${page.slug}`, "DELETE")),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 404, 404, 404]);
    expect(await scalar(h.db(), "SELECT count(*)::int FROM page_deletions WHERE page_id=$1", [page.id])).toBe(1);
  });

  it("runs the delete again when it loses a deadlock to a writer", async () => {
    const page = await h.page();
    const created = await h.call(`/api/v1/pages/${page.id}/incidents`, "POST", { title: "Down", body: "Down." });
    const incident = (await created.json()).id as string;
    const audited = await scalar(h.db(), "SELECT count(*)::int FROM audit_log WHERE page_id=$1", [page.id]);
    const writer = await h.db().connect();
    try {
      // The writer detects deadlocks last, so the delete is the one PostgreSQL aborts.
      await writer.query("SET deadlock_timeout = '10s'");
      await writer.query("BEGIN");
      await writer.query("SELECT id FROM incidents WHERE id=$1 FOR UPDATE", [incident]);
      const deleting = h.call(`/api/v1/pages/${page.id}?confirm=${page.slug}`, "DELETE");
      let waiting = 0;
      for (let i = 0; i < 250 && !waiting; i++) {
        waiting = await scalar(h.db(),
          "SELECT count(*)::int FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE 'DELETE FROM pages%'");
        if (!waiting) await new Promise((r) => setTimeout(r, 20));
      }
      expect(waiting).toBe(1);
      // The writer now needs a key lock on the page the delete holds.
      await writer.query("INSERT INTO audit_log(page_id,actor,action,entity_type) VALUES($1,'test','touch','incident')", [page.id]);
      await writer.query("COMMIT");
      const res = await deleting;
      expect(res.status).toBe(200);
      // The writer's row committed before the second attempt, which counted it.
      expect((await res.json()).removed.audit_entries).toBe(audited + 1);
    } finally {
      writer.release();
    }
    expect(await scalar(h.db(), "SELECT count(*)::int FROM pages WHERE id=$1", [page.id])).toBe(0);
    expect(await scalar(h.db(), "SELECT count(*)::int FROM page_deletions WHERE page_id=$1", [page.id])).toBe(1);
  });

  it("deletes a page whose slug is too long for a NOTIFY payload", async () => {
    const page = await h.page("x".repeat(9000));
    expect((await h.call(`/api/v1/pages/${page.id}?confirm=${page.slug}`, "DELETE")).status).toBe(200);
  });

  it("confirms a legacy empty-slug page by its id, never by an empty confirm", async () => {
    const page = await h.page("");
    expect((await h.call(`/api/v1/pages/${page.id}?confirm=`, "DELETE")).status).toBe(400);
    expect((await h.call(`/api/v1/pages/${page.id}?confirm=${page.id}`, "DELETE")).status).toBe(200);
  });

  it("refuses blank and oversized slugs at creation", async () => {
    for (const slug of ["", "  ", "x".repeat(201), "a\u0000b"])
      expect((await h.call("/api/v1/pages", "POST", { slug, name: "x" })).status).toBe(400);
    expect((await h.call("/api/v1/pages", "POST", { slug: "x".repeat(200), name: "x" })).status).toBe(201);
  });
});
