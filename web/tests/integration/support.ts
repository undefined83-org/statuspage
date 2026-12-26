import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, vi } from "vitest";
import { createPool, type Queryable } from "@status-page/core/db";
import { run_migrations } from "@status-page/core/migrate";
import { create, type Scope } from "@status-page/core/api_token";
import { admin } from "../../src/lib/server/admin";
import { integration } from "../../src/lib/server/incident-api";
import { HttpError, text } from "../../src/lib/server/http";
import { page_view, page_by_slug } from "../../src/lib/server/contract";
import { operationFor } from "../../src/lib/contract/operations";

/**
 * Every successful API exchange a test sees must match its operation in
 * web/src/lib/contract (status-page#66): the declared success status, the
 * response schema, and the request schema for the body the server accepted
 * (a schema stricter than the route would refuse what the server takes). A
 * route that drifts from the contract fails here, not in the admin app.
 */
export async function checkContract(method: string, path: string, response: Response, request?: unknown) {
  if (!response.ok) return;
  const op = operationFor(method, new URL(path, "https://status.example").pathname.slice("/api/v1".length));
  if (!op) return;
  if (response.status !== op.status)
    throw new Error(`${op.id}: answered ${response.status}, the contract says ${op.status}`);
  if (op.request && request !== undefined) {
    const sent = op.request.safeParse(request);
    if (!sent.success)
      throw new Error(`${op.id}: the server accepted a request its schema refuses: ${JSON.stringify(sent.error.issues.slice(0, 3))}`);
  }
  if (!op.response || method === "HEAD") return;
  const type = op.responseType ?? "application/json";
  if (!response.headers.get("content-type")?.startsWith(type))
    throw new Error(`${op.id}: answered ${response.headers.get("content-type")}, the contract says ${type}`);
  const answer = type === "application/json" ? await response.clone().json() : await response.clone().text();
  const parsed = op.response.safeParse(answer);
  if (!parsed.success)
    throw new Error(`${op.id}: response does not match its schema: ${JSON.stringify(parsed.error.issues.slice(0, 3))}`);
}
export const enabled = Boolean(process.env.STATUS_PAGE_TEST_DATABASE_URL);
export function harness() {
  let closing = false;
  let pool: ReturnType<typeof createPool>,
    control: ReturnType<typeof createPool>;
  const name = "web_api_" + randomUUID().replaceAll("-", "");
  beforeAll(async () => {
    if (!enabled) return;
    const url = new URL(process.env.STATUS_PAGE_TEST_DATABASE_URL!);
    // Fixture seeding and migrations are bulk work on slow CI runners, not request queries: no statement cap.
    control = createPool(url.toString(), { statementTimeoutMs: 0 });
    const version = (await control.query("SHOW server_version_num")).rows[0]
      .server_version_num;
    if (Math.floor(Number(version) / 10000) !== 16)
      throw new Error("Parity integration tests require PostgreSQL 16");
    await control.query(`CREATE DATABASE ${name}`);
    url.pathname = "/" + name;
    pool = createPool(url.toString(), { statementTimeoutMs: 0 });
    pool.on("error", () => {
      if (!closing)
        throw new Error("Unexpected PostgreSQL pool connection failure");
    });
    await run_migrations(pool);
    vi.stubEnv("STATUS_PAGE_ADMIN_TOKEN", "test-admin-token-secret");
    vi.stubEnv("STATUS_PAGE_SESSION_KEY", "03".repeat(32));
    vi.stubEnv("STATUS_PAGE_PUBLIC_URL", "https://status.example");
    vi.stubEnv(
      "STATUS_PAGE_OIDC_REDIRECT_URI",
      "https://status.example/auth/callback",
    );
  }, 30000);
  beforeEach(async () => {
    if (pool) await pool.query("TRUNCATE pages,admin_users,api_tokens CASCADE");
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    closing = true;
    if (pool) await pool.end();
    if (control) {
      await control.query(`DROP DATABASE IF EXISTS ${name}`);
      await control.end();
    }
  }, 15000);
  const db = () => pool;
  async function page(slug = "test-" + randomUUID()) {
    return (
      await pool.query(
        "INSERT INTO pages(slug,name) VALUES($1,$1) RETURNING id,slug",
        [slug],
      )
    ).rows[0] as { id: string; slug: string };
  }
  async function component(
    page_id: string,
    name = "API",
    group_id: string | null = null,
  ) {
    return (
      await pool.query(
        "INSERT INTO components(page_id,name,group_id) VALUES($1,$2,$3) RETURNING id",
        [page_id, name, group_id],
      )
    ).rows[0].id as string;
  }
  async function source(
    page_id: string,
    component_id: string,
    interval_seconds = 60,
  ) {
    return (
      await pool.query(
        "INSERT INTO status_sources(page_id,component_id,kind,interval_seconds) VALUES($1,$2,'http',$3) RETURNING id",
        [page_id, component_id, interval_seconds],
      )
    ).rows[0].id as string;
  }
  async function observe(
    page_id: string,
    component_id: string,
    source_id: string,
    at: Date,
    status = "operational",
  ) {
    await pool.query(
      "INSERT INTO component_checks_history(page_id,component_id,source_id,observed_at,status) VALUES($1,$2,$3,$4,$5)",
      [page_id, component_id, source_id, at, status],
    );
  }
  async function view(slug: string) {
    const p = await page_by_slug(pool, slug);
    if (!p) throw new Error("fixture page missing");
    return page_view(pool, p[0], slug, p[1], p[2], p[3]);
  }
  async function call(
    path: string,
    method = "GET",
    payload?: unknown,
    headers: Record<string, string> = {
      authorization: "Bearer test-admin-token-secret",
    },
  ) {
    const request = new Request("https://status.example" + path, {
      method,
      headers: {
        ...(payload === undefined
          ? {}
          : { "content-type": "application/json" }),
        ...headers,
      },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    try {
      const response = (await admin(pool, request)) ?? text("", 404);
      await checkContract(method, path, response, payload);
      return response;
    } catch (e) {
      if (e instanceof HttpError) return text(e.message, e.status, e.headers);
      throw e;
    }
  }
  async function token(
    page_id: string | null,
    scope: string = "incident:write",
    reporter: unknown = null,
  ) {
    const minted = await create(
      pool,
      "test agent",
      scope as Scope,
      page_id,
      "test:operator",
      null,
    );
    if (reporter)
      await pool.query("UPDATE api_tokens SET reporter=$2 WHERE id=$1", [
        minted.row.id,
        JSON.stringify(reporter),
      ]);
    return minted;
  }
  async function nextao(
    page_id: string,
    token: string,
    path = "/incidents",
    method = "GET",
    payload?: unknown,
    key?: string,
  ) {
    return integration(
      pool,
      new Request("https://status.example/api/nextao/v1" + path, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "x-status-page-id": page_id,
          ...(key ? { "idempotency-key": key } : {}),
          ...(payload === undefined
            ? {}
            : { "content-type": "application/json" }),
        },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      }),
    );
  }
  return { db, page, component, source, observe, view, call, token, nextao };
}
export type Harness = ReturnType<typeof harness>;
export async function scalar(db: Queryable, sql: string, args: unknown[] = []) {
  return Object.values((await db.query(sql, args)).rows[0])[0] as any;
}
