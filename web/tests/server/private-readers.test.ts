import { afterEach, expect, it, vi } from "vitest";
import { readerSettings } from "../../src/lib/server/config";
import { privateResponse, readerRoute, viewerGate } from "../../src/lib/server/private-readers";
import { resolve_session } from "../../src/lib/server/auth";
import { sign, set_cookie } from "../../src/lib/server/session";
import type { Queryable } from "../../src/lib/server/db";

afterEach(() => vi.unstubAllEnvs());
it("keeps an unset deployment public and rejects malformed viewer lists", () => {
  expect(readerSettings.parse({}).STATUS_PAGE_PRIVATE_VIEWERS).toBeUndefined();
  for (const value of ["", "null", "[]", "oops", '[" "]', "[1]"])
    expect(readerSettings.safeParse({STATUS_PAGE_PRIVATE_VIEWERS:value}).success).toBe(false);
  expect(readerSettings.parse({STATUS_PAGE_PRIVATE_VIEWERS:'["reader"]'}).STATUS_PAGE_PRIVATE_VIEWERS).toEqual(["reader"]);
});
it("separates reader and operator permissions", async () => {
  const key = Buffer.alloc(32, 7);
  vi.stubEnv("STATUS_PAGE_SESSION_KEY", key.toString("hex"));
  const db = { query: vi.fn().mockResolvedValue({rows:[{user_id:"reader",is_admin:false,session_epoch:0}],rowCount:0}) } as unknown as Queryable;
  const request = new Request("https://status.example/demo", {headers:{
    cookie:set_cookie(sign({sub:"reader",epoch:0,exp:Math.floor(Date.now()/1000)+60},key))
  }});
  expect(await viewerGate(db,request,["reader"],true)).toBeNull();
  expect((await viewerGate(db,request,["other"],true))?.status).toBe(403);
  expect((await resolve_session(db, request)).status).toBe(403);
});
it("marks reader responses private", () => {
  const response=privateResponse(new Response("ok",{headers:{"access-control-allow-origin":"*"}}));
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.has("access-control-allow-origin")).toBe(false);
  expect(response.headers.get("vary")).toContain("Cookie");
  expect(readerRoute("/auth/login", false)).toBe(false);
  expect(readerRoute("/admin/api/v2/summary.json", true)).toBe(true);
});
