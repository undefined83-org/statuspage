import type { Queryable } from "./db";
import { tx } from "./db";
import { require_same_origin } from "./csrf";
import { resolve_identity } from "./auth";
import { HttpError, json, one } from "./http";
import { record } from "./mutations";
import { PageCreateRequest } from "../contract/schemas";
import { configuredRoot } from "./config";

const reserved = new Set(["admin","auth","api","static","data","sse","subscribe","uptime",
  "incidents","history","maintenances","healthz","readyz","versions","setup","new"]);

/** A slug is the first segment of the page's address, so it must not hide one of the server's own. */
export function checkSlug(slug: string) {
  if (slug.length > 200 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || reserved.has(slug))
    throw new HttpError(400,
      "slug must be 1–200 lowercase letters and digits with single hyphens between them, and not a reserved address");
}

export function firstPageFields(input: unknown) {
  const result = PageCreateRequest.safeParse(input);
  if (!result.success) throw new HttpError(400, "A page name and slug are required");
  const {slug,name,branding} = result.data;
  if (!/^[a-z][a-z0-9-]{1,61}[a-z0-9]$/.test(slug) || reserved.has(slug) || slug === configuredRoot())
    throw new HttpError(400, "Choose a different 3–63 character page address");
  if (!name.trim() || name.trim().length > 100 || branding !== undefined)
    throw new HttpError(400, "Supply a page name of up to 100 characters and no branding");
  return { slug, name:name.trim() };
}

// Global administrators and service tokens keep the existing page creation path.
export async function firstPage(db: Queryable, request: Request, read: () => Promise<unknown>) {
  if (request.headers.has("authorization")) return null;
  const who = await resolve_identity(db, request);
  if (who.admin) return null;
  const actor = who.actor;
  if (!actor) throw new HttpError(401);
  require_same_origin(request);
  const fields = firstPageFields(await read());
  try {
    const created = await tx(db, async (c) => {
      const page = await one(c,
        "INSERT INTO pages(slug,name,branding) VALUES($1,$2,'{}') RETURNING id",
        [fields.slug,fields.name], "page");
      const claimed = await c.query(
        "INSERT INTO first_pages(user_id,page_id) VALUES($1,$2) ON CONFLICT (user_id) DO NOTHING",
        [actor,page.id]);
      if (!claimed.rowCount) throw new HttpError(409, "This account already created a page");
      await c.query(
        "INSERT INTO admin_page_roles(page_id,user_id,role,granted_by) VALUES($1,$2,'owner',$2)",
        [page.id,actor]);
      await record(c,page.id,actor,"create","page",page.id,null,fields);
      await record(c,page.id,actor,"create","page_role",null,null,{user_id:actor,role:"owner"});
      return {id:page.id};
    });
    return json(created,201);
  } catch (e) {
    if ((e as {code?:string}).code === "23505") throw new HttpError(409,"Page address already taken");
    throw e;
  }
}
