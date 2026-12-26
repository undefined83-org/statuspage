import { describe, expect, it } from "vitest";
import { PageRole, PageRoleList } from "../../src/lib/contract/schemas";
import { COOKIE_NAME, sign_value } from "../../src/lib/server/session";
import { resolve_session } from "../../src/lib/server/auth";
import { firstPage } from "../../src/lib/server/first-page";
import { pageRoles } from "../../src/lib/server/page-roles";
import { HttpError } from "../../src/lib/server/http";
import { enabled, harness, scalar } from "./support";

const KEY = Buffer.from("03".repeat(32), "hex");

describe.skipIf(!enabled)("per-page roles — PostgreSQL 16", () => {
  const h = harness();

  /** A signed-in user who is not a global admin; same-origin headers for writes. */
  async function user(id: string, roles: Record<string, string> = {}) {
    await h.db().query("INSERT INTO admin_users (user_id,email) VALUES ($1,$2)", [id, `${id}@example.invalid`]);
    for (const [page, role] of Object.entries(roles))
      await h.db().query("INSERT INTO admin_page_roles (page_id,user_id,role,granted_by) VALUES ($1,$2,$3,'test')", [page, id, role]);
    const cookie = `${COOKIE_NAME}=${sign_value({ sub: id, epoch: 0, exp: Math.floor(Date.now() / 1000) + 600 }, KEY)}`;
    return { cookie, origin: "https://status.example", "sec-fetch-site": "same-origin" };
  }

  it("creates one owned page and rolls back the second address", async () => {
    const headers = await user("new-member");
    const request = new Request("https://status.example/api/v1/pages", {method:"POST",headers});
    const create = (slug:string) => firstPage(h.db(),request,async()=>({slug,name:"Example"}));
    const res = await create("first-address");
    expect(res?.status).toBe(201);
    const {id} = await res!.json();
    expect(await scalar(h.db(),"SELECT role FROM admin_page_roles WHERE page_id=$1 AND user_id='new-member'",[id])).toBe("owner");
    await expect(create("second-address")).rejects.toMatchObject({status:409});
    expect(await scalar(h.db(),"SELECT count(*)::int FROM pages WHERE slug='second-address'")).toBe(0);
  });

  it("lets a user with no role nowhere, and a user with one role into that page only", async () => {
    const a = await h.page(), b = await h.page();
    const none = await user("u-none");
    const req = (headers: Record<string, string>) => new Request("https://status.example/admin/", { headers });
    expect((await resolve_session(h.db(), req(none))).status).toBe(403);
    expect((await h.call("/api/v1/pages", "GET", undefined, none)).status).toBe(403);

    const viewer = await user("u-viewer", { [a.id]: "viewer" });
    expect(await resolve_session(h.db(), req(viewer))).toEqual({ status: 200, actor: "u-viewer", admin: false });
    const list = await h.call("/api/v1/pages", "GET", undefined, viewer);
    expect((await list.json()).map((p: { id: string }) => p.id)).toEqual([a.id]);
    expect((await h.call(`/api/v1/pages/${a.id}`, "GET", undefined, viewer)).status).toBe(200);
    // Another page, a page that does not exist and a component on another page all look absent.
    const other = await h.component(b.id);
    for (const path of [`/api/v1/pages/${b.id}`, `/api/v1/pages/${crypto.randomUUID()}`])
      expect((await h.call(path, "GET", undefined, viewer)).status).toBe(404);
    expect((await h.call(`/api/v1/components/${other}`, "PATCH", { name: "x" }, viewer)).status).toBe(404);
  });

  it("gives each role its own reach on its page", async () => {
    const page = await h.page();
    const component = await h.component(page.id);
    const viewer = await user("v", { [page.id]: "viewer" });
    const editor = await user("e", { [page.id]: "editor" });
    const owner = await user("o", { [page.id]: "owner" });
    const incident = { title: "Down", body: "Down." };

    // viewer: reads only.
    expect((await h.call(`/api/v1/pages/${page.id}/incidents`, "POST", incident, viewer)).status).toBe(403);
    expect((await h.call(`/api/v1/pages/${page.id}/subscribers`, "GET", undefined, viewer)).status).toBe(403);
    expect((await h.call(`/api/v1/pages/${page.id}/activity`, "GET", undefined, viewer)).status).toBe(403);

    // editor: incidents, maintenance and component status, not page set-up.
    const created = await h.call(`/api/v1/pages/${page.id}/incidents`, "POST", incident, editor);
    expect(created.status).toBe(201);
    const { id } = await created.json();
    expect((await h.call(`/api/v1/incidents/${id}/updates`, "POST", { status: "resolved", body: "Fixed." }, editor)).status).toBe(201);
    expect((await h.call(`/api/v1/components/${component}/status`, "POST", { status: "degraded" }, editor)).status).toBe(200);
    expect((await h.call(`/api/v1/components/${component}`, "PATCH", { name: "Renamed" }, editor)).status).toBe(403);
    expect((await h.call(`/api/v1/pages/${page.id}`, "PATCH", { name: "Renamed" }, editor)).status).toBe(403);
    expect((await h.call(`/api/v1/pages/${page.id}/roles`, "GET", undefined, editor)).status).toBe(403);

    // owner: the page's set-up, but not deleting it, creating pages or API keys.
    expect((await h.call(`/api/v1/components/${component}`, "PATCH", { name: "Renamed" }, owner)).status).toBe(200);
    expect((await h.call(`/api/v1/pages/${page.id}/subscribers`, "GET", undefined, owner)).status).toBe(200);
    expect((await h.call(`/api/v1/pages/${page.id}?confirm=${page.slug}`, "DELETE", undefined, owner)).status).toBe(403);
    expect((await h.call("/api/v1/pages", "POST", { slug: "new-page", name: "New" }, owner)).status).toBe(403);
    expect((await h.call("/api/v1/tokens", "GET", undefined, owner)).status).toBe(403);
    // A probe source points the worker's network: global admins only.
    expect((await h.call(`/api/v1/components/${component}/sources`, "POST", { kind: "http", config: {} }, owner)).status).toBe(403);
    expect(await scalar(h.db(), "SELECT count(*)::int FROM status_sources WHERE component_id=$1", [component])).toBe(0);
    expect((await h.call(`/api/v1/pages/${page.id}/sources`, "GET", undefined, owner)).status).toBe(403);
    expect((await h.call(`/api/v1/sources/${component}`, "PATCH", { enabled: false }, owner)).status).toBe(403);
    expect(await scalar(h.db(), "SELECT count(*)::int FROM pages WHERE id=$1", [page.id])).toBe(1);
  });

  it("manages roles: grant, change, list, remove, with an audit trail", async () => {
    const page = await h.page();
    const base = `/api/v1/pages/${page.id}/roles`;
    // A user who has never signed in can be given a role; it waits for their first sign-in.
    const put = await h.call(`${base}/gitlab%3A42`, "PUT", { role: "editor" });
    expect(put.status).toBe(200);
    expect(PageRole.parse(await put.json())).toMatchObject({ user_id: "gitlab:42", role: "editor", granted_by: "token:service" });
    expect(await scalar(h.db(), "SELECT is_admin FROM admin_users WHERE user_id='gitlab:42'")).toBe(false);
    // The same role again changes nothing; another role replaces it.
    expect((await h.call(`${base}/gitlab%3A42`, "PUT", { role: "editor" })).status).toBe(200);
    expect((await h.call(`${base}/gitlab%3A42`, "PUT", { role: "owner" })).status).toBe(200);
    const list = PageRoleList.parse(await (await h.call(base)).json());
    expect(list.map((r) => [r.user_id, r.role])).toEqual([["gitlab:42", "owner"]]);
    expect((await h.call(`${base}/gitlab%3A42`)).status).toBe(200);

    // An owner manages the page's roles too.
    const owner = await user("o2", { [page.id]: "owner" });
    expect((await h.call(`${base}/someone`, "PUT", { role: "viewer" }, owner)).status).toBe(200);
    expect((await h.call(`${base}/someone`, "DELETE", undefined, owner)).status).toBe(204);

    expect((await h.call(`${base}/gitlab%3A42`, "DELETE")).status).toBe(204);
    expect((await h.call(`${base}/gitlab%3A42`, "DELETE")).status).toBe(404);
    expect((await h.call(`${base}/gitlab%3A42`)).status).toBe(404);
    const audit = (await h.db().query(
      "SELECT action,actor FROM audit_log WHERE page_id=$1 AND entity_type='page_role' ORDER BY created_at,id", [page.id],
    )).rows.map((r) => `${r.action}:${r.actor}`);
    expect(audit).toEqual(["create:token:service", "update:token:service", "create:o2", "delete:o2", "delete:token:service"]);
  });

  it("refuses bad input, and a removed role takes effect at once", async () => {
    const page = await h.page();
    const base = `/api/v1/pages/${page.id}/roles`;
    for (const payload of [{ role: "admin" }, { role: null }, {}, []])
      expect((await h.call(`${base}/u1`, "PUT", payload)).status).toBe(400);
    expect((await h.call(`${base}/%00`, "PUT", { role: "viewer" })).status).toBe(400);
    expect((await h.call(`/api/v1/pages/${crypto.randomUUID()}/roles/u1`, "PUT", { role: "viewer" })).status).toBe(404);

    const viewer = await user("gone", { [page.id]: "viewer" });
    expect((await h.call(`/api/v1/pages/${page.id}`, "GET", undefined, viewer)).status).toBe(200);
    expect((await h.call(`${base}/gone`, "DELETE")).status).toBe(204);
    expect((await h.call(`/api/v1/pages/${page.id}`, "GET", undefined, viewer)).status).toBe(403);
    // Deleting the page removes its roles with it.
    await h.call(`${base}/kept`, "PUT", { role: "owner" });
    expect((await h.call(`/api/v1/pages/${page.id}?confirm=${page.slug}`, "DELETE")).status).toBe(200);
    expect(await scalar(h.db(), "SELECT count(*)::int FROM admin_page_roles WHERE page_id=$1", [page.id])).toBe(0);
  });

  it("shows profiles to admins only, and rechecks an owner inside the write", async () => {
    const page = await h.page();
    const base = `/api/v1/pages/${page.id}/roles`;
    await h.db().query("INSERT INTO admin_users (user_id,email,name) VALUES ('known','known@example.invalid','Known')");
    const owner = await user("o4", { [page.id]: "owner" });
    const granted = PageRole.parse(await (await h.call(`${base}/known`, "PUT", { role: "viewer" }, owner)).json());
    expect(granted).toMatchObject({ user_id: "known", email: null, name: null });
    for (const r of PageRoleList.parse(await (await h.call(base, "GET", undefined, owner)).json()))
      expect([r.email, r.name]).toEqual([null, null]);
    const asAdmin = PageRoleList.parse(await (await h.call(base)).json());
    expect(asAdmin.map((r) => [r.user_id, r.role, r.email])).toEqual([
      ["o4", "owner", "o4@example.invalid"],
      ["known", "viewer", "known@example.invalid"],
    ]);

    // The owner is demoted while a grant is in flight: the write refuses it.
    const req = () => new Request(`https://status.example${base}/o4`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ role: "owner" }),
    });
    await h.call(`${base}/o4`, "PUT", { role: "viewer" });
    await expect(pageRoles(h.db(), req(), page.id, "o4", "PUT", { actor: "o4", admin: false })).rejects.toMatchObject({ status: 403 });
    await h.call(`${base}/o4`, "DELETE");
    await expect(pageRoles(h.db(), req(), page.id, "o4", "PUT", { actor: "o4", admin: false })).rejects.toBeInstanceOf(HttpError);
    expect(await scalar(h.db(), "SELECT count(*)::int FROM admin_page_roles WHERE user_id='o4'")).toBe(0);
  });

  it("stamps a role change when it gets the page lock, not when its transaction began", async () => {
    const page = await h.page();
    const base = `/api/v1/pages/${page.id}/roles`;
    const blocker = await h.db().connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT 1 FROM pages WHERE id=$1 FOR NO KEY UPDATE", [page.id]);
      const started = new Date();
      const grant = h.call(`${base}/late`, "PUT", { role: "editor" });
      await new Promise((r) => setTimeout(r, 300));
      await blocker.query("COMMIT");
      expect((await grant).status).toBe(200);
      const at = await scalar(h.db(),
        "SELECT created_at FROM audit_log WHERE page_id=$1 AND entity_type='page_role'", [page.id]) as Date;
      const granted = await scalar(h.db(),
        "SELECT granted_at FROM admin_page_roles WHERE page_id=$1 AND user_id='late'", [page.id]) as Date;
      // Both times fall after the lock was released, so lock order is activity order.
      expect(+at - +started).toBeGreaterThanOrEqual(250);
      expect(+granted - +started).toBeGreaterThanOrEqual(250);
    } finally {
      blocker.release();
    }
  });

  it("checks the session cookie's origin on writes", async () => {
    const page = await h.page();
    const owner = await user("o3", { [page.id]: "owner" });
    const res = await h.call(`/api/v1/pages/${page.id}`, "PATCH", { name: "X" }, { cookie: owner.cookie, origin: "https://evil.example" });
    expect(res.status).toBe(403);
  });
});
