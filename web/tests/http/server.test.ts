import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, it, expect, vi } from "vitest";
import { sign, set_cookie } from "../../src/lib/server/session";
import { harness, enabled as databaseEnabled } from "../integration/support";
// Every test here spawns one or more built server processes. In CI, next to
// the CPU-heavy race suites in parallel files, "serves the configured page at
// /" took over 5 s against 0.5 s locally (job 297593, status-page#42), so the
// 5 s default fails them at random. Same limit as the slowest tests below.
vi.setConfig({ testTimeout: 30_000 });
const enabled = process.env.STATUS_PAGE_TEST_HTTP === "1";
async function server(
  databaseUrl = "postgres://test@127.0.0.1:1/unavailable",
  extra: Record<string, string> = {},
) {
  const child = spawn(process.execPath, ["build/index-http.js"], {
    cwd: resolve("."),
    env: {
      ...process.env,
      PORT: "0",
      HOST: "127.0.0.1",
      DATABASE_URL: databaseUrl,
      STATUS_PAGE_TRUSTED_PROXIES: "192.0.2.1",
      STATUS_PAGE_SESSION_KEY: "03".repeat(32),
      STATUS_PAGE_OIDC_ISSUER: "https://gitlab.example",
      STATUS_PAGE_OIDC_CLIENT_ID: "status-page",
      STATUS_PAGE_OIDC_CLIENT_SECRET: "test-client-secret",
      STATUS_PAGE_OIDC_REDIRECT_URI: "https://status.example/auth/callback",
      ADMIN_DIR: resolve("../admin/build"),
      PUBLIC_STATIC_DIR: resolve("../public/static"),
      ...extra,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const origin = await new Promise<string>((resolve, reject) => {
    let output = "";
    const timer = setTimeout(
      () => reject(new Error("HTTP startup timeout")),
      10000,
    );
    child.stdout.on("data", (data) => {
      output += data;
      const match = /listening on 127\.0\.0\.1:(\d+)/.exec(output);
      if (match) {
        clearTimeout(timer);
        resolve("http://127.0.0.1:" + match[1]);
      }
    });
    child.once("exit", () => {
      clearTimeout(timer);
      reject(new Error("HTTP process exited before listening"));
    });
  });
  return {
    origin,
    async close() {
      child.kill("SIGTERM");
      await once(child, "exit");
    },
  };
}
describe.skipIf(!enabled)("built single HTTP server / SSR boundary", () => {
  it("auth health is public, uncached and PII-free without a database or sign-in", async () => {
    const app = await server(undefined, { STATUS_PAGE_ROOT_SLUG: "healthz" });
    try {
      const login = await fetch(app.origin + "/auth/login", { redirect: "manual" });
      expect(login.status).toBe(302);
      const admin = await fetch(app.origin + "/admin", { redirect: "manual" });
      expect(admin.status).toBe(302);
      for (const headers of [{}, { cookie: "__Host-sp_session=private-cookie; email=private@example.test", authorization: "Bearer private-bearer" }] as Record<string, string>[]) {
        const response = await fetch(app.origin + "/healthz/auth", { headers });
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(response.headers.get("content-type")).toContain("application/json");
        expect(response.headers.getSetCookie()).toEqual([]);
        const body = await response.json();
        expect(Object.keys(body).sort()).toEqual(["counts", "revision", "since"]);
        expect(body.revision).toEqual(expect.any(String));
        expect(new Date(body.since).toISOString()).toBe(body.since);
        expect(body.counts).toEqual({ "login.start": 1, "session.missing": 1 });
        expect(JSON.stringify(body)).not.toMatch(/private|email|subject|actor|token|cookie|operator|secret|status-page/);
      }
      const head = await fetch(app.origin + "/healthz/auth", { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("cache-control")).toBe("no-store");
      expect(await head.text()).toBe("");
      for (const method of ["POST", "PUT", "PATCH", "DELETE"])
        expect((await fetch(app.origin + "/healthz/auth", { method })).status).toBe(405);
    } finally { await app.close(); }
  });

  it("public API/feed methods, CORS and root-slug redirects need no DB or cookies", async () => {
    const app = await server(undefined, { STATUS_PAGE_ROOT_SLUG: "public-root" });
    try {
      for (const path of ["/api/v2/summary.json", "/other/api/v2/incidents/unresolved.json", "/history.rss", "/other/history.atom"]) {
        for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
          const r = await fetch(app.origin + path, { method, headers: { cookie: "broken=session", origin: "https://reader.example", "content-type": "application/x-www-form-urlencoded" } });
          expect(r.status).toBe(405);
          expect(r.headers.get("allow")).toBe("GET,HEAD");
          expect(r.headers.get("access-control-allow-origin")).toBe("*");
          expect(r.headers.get("access-control-allow-credentials")).toBeNull();
          expect(r.headers.getSetCookie()).toHaveLength(0);
        }
      }
      for (const type of ["text/plain", "multipart/form-data; boundary=test"])
        expect((await fetch(app.origin + "/history.rss", {
          method: "POST", headers: { origin: "https://reader.example", "content-type": type }, body: "ignored",
        })).status).toBe(405);
      const missing = await fetch(app.origin + "/api/v2/not-an-endpoint.json");
      expect(missing.status).toBe(404);
      expect(missing.headers.get("access-control-allow-origin")).toBe("*");
      for (const tail of ["api/v2/summary.json", "history.rss", "history.atom"]) {
        const r = await fetch(app.origin + "/public-root/" + tail, { redirect: "manual" });
        expect(r.status).toBe(301);
        expect(r.headers.get("location")).toBe("/" + tail);
        expect(r.headers.get("access-control-allow-origin")).toBe("*");
      }
      for (const openRedirect of [
        "/public-root//evil.example/phish?x=1",
        "/public-root///evil.example/phish",
      ]) {
        const r = await fetch(app.origin + openRedirect, { redirect: "manual" });
        expect(r.status, openRedirect).toBe(404);
        expect(r.headers.get("location"), openRedirect).toBeNull();
      }
    } finally { await app.close(); }
  });

  it("public rate-limit responses retain CORS and do not cache errors", async () => {
    const app = await server();
    try {
      const responses = await Promise.all(Array.from({ length: 75 }, () => fetch(app.origin + "/api/v2/status.json")));
      expect(responses.some((r) => r.status === 429)).toBe(true);
      for (const r of responses) {
        expect(r.headers.get("access-control-allow-origin")).toBe("*");
        expect(r.headers.get("cache-control")).toBe("no-store");
        expect(r.headers.get("content-type")).toBe("application/json; charset=utf-8");
      }
    } finally { await app.close(); }
  });
  it("cookie logout enforces origin for bodyless, JSON and octet-stream POSTs, and reports revocation failure", async () => {
    const app = await server();
    const cookie = set_cookie(
      sign(
        {
          sub: "operator",
          epoch: 0,
          exp: Math.floor(Date.now() / 1000) + 3600,
        },
        Buffer.alloc(32, 3),
      ),
    );
    try {
      for (const contentType of [
        undefined,
        "application/json",
        "application/octet-stream",
      ]) {
        for (const origin of ["https://evil.example", "null"]) {
          const response = await fetch(app.origin + "/auth/logout", {
            method: "POST",
            headers: {
              cookie,
              origin,
              ...(contentType ? { "content-type": contentType } : {}),
            },
            ...(contentType ? { body: "{}" } : {}),
          });
          expect(response.status).toBe(403);
          expect(response.headers.getSetCookie()).toHaveLength(0);
        }
      }
      for (const headers of [
        {},
        { "sec-fetch-site": "cross-site" },
        { "sec-fetch-site": "same-site" },
        { origin: "null", "sec-fetch-site": "same-origin" },
        { origin: app.origin },
      ] as Record<string, string>[]) {
        expect(
          (
            await fetch(app.origin + "/auth/logout", {
              method: "POST",
              headers: { cookie, ...headers },
            })
          ).status,
        ).toBe(403);
      }
      for (const headers of [
        { origin: "https://status.example" },
        { "sec-fetch-site": "same-origin" },
      ] as Record<string, string>[]) {
        const response = await fetch(app.origin + "/auth/logout", {
          method: "POST",
          headers: { cookie, ...headers },
        });
        // This server deliberately has an unavailable DB. Passing CSRF reaches revocation.
        expect(response.status).toBe(503);
        expect(response.headers.getSetCookie()).toHaveLength(2);
      }
    } finally {
      await app.close();
    }
  });
  it("env bearer writes need no Origin even with a cookie; public subscription forms keep their existing behavior", async () => {
    const app = await server(undefined, {
      STATUS_PAGE_ADMIN_TOKEN: "test-http-bearer",
      ORIGIN: "https://status.example",
    });
    const cookie = set_cookie(
      sign(
        {
          sub: "operator",
          epoch: 0,
          exp: Math.floor(Date.now() / 1000) + 3600,
        },
        Buffer.alloc(32, 3),
      ),
    );
    try {
      const response = await fetch(app.origin + "/api/v1/pages", {
        method: "POST",
        headers: {
          cookie,
          authorization: "Bearer test-http-bearer",
          "content-type": "application/json",
        },
        body: "{}",
      });
      expect(response.status).toBe(422); // Normal body validation, no DB required.
      // Admin API answers depend on the caller, errors too: never cacheable.
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      for (const origin of ["https://status.example", "https://evil.example"]) {
        const subscribe = await fetch(app.origin + "/api/v1/subscribe", {
          method: "POST",
          headers: { cookie, origin, "content-type": "application/json" },
          body: "{}",
        });
        expect(subscribe.status).toBe(422);
        const response = await fetch(
          app.origin + "/api/v1/subscribe/confirm/invalid",
          {
            method: "POST",
            headers: {
              origin,
              "content-type": "application/x-www-form-urlencoded",
            },
            body: "",
          },
        );
        // SvelteKit already blocks cross-origin form POSTs before custom dispatch.
        expect(response.status).toBe(
          origin === "https://status.example" ? 404 : 403,
        );
      }
    } finally {
      await app.close();
    }
  });
  it("health stays alive while readiness fails closed; public internal/unmatched routes stay empty 404", async () => {
    const app = await server();
    try {
      const health = await fetch(app.origin + "/healthz");
      expect(health.status).toBe(200);
      expect(await health.text()).toBe("ok");
      const start = Date.now(),
        ready = await fetch(app.origin + "/readyz");
      expect(ready.status).toBe(503);
      expect(await ready.text()).toBe("not ready");
      expect(Date.now() - start).toBeLessThan(2500);
      for (const path of [
        "/data/page/example",
        "/data/page/missing",
        "/not/a/route",
      ]) {
        const r = await fetch(app.origin + path);
        expect(r.status).toBe(404);
        expect(await r.text()).toBe("");
        expect(r.headers.get("content-type")).toBeNull();
        expect(r.headers.get("content-security-policy")).not.toContain(
          "nonce-",
        );
      }
    } finally {
      await app.close();
    }
  });
  it("security headers cover built adapter assets, public static files, auth, errors and HEAD", async () => {
    const app = await server();
    try {
      for (const path of [
        "/_pub/version.json",
        "/static/status.css",
        "/healthz",
        "/data/page/example",
        "/auth/login",
      ]) {
        const r = await fetch(app.origin + path, { redirect: "manual" });
        expect(r.headers.get("strict-transport-security")).toBe(
          "max-age=31536000; includeSubDomains",
        );
        expect(r.headers.get("x-frame-options")).toBe("DENY");
        expect(r.headers.get("x-content-type-options")).toBe("nosniff");
        expect(r.headers.get("permissions-policy")).toBe(
          "geolocation=(), microphone=(), camera=()",
        );
        expect(r.headers.get("content-security-policy")).toContain(
          "frame-ancestors 'none'",
        );
      }
      const head = await fetch(app.origin + "/healthz", { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe("");
      for (const file of ["htmx.min.js", "sse.js", "live-state.js"])
        expect((await fetch(app.origin + "/static/" + file)).status).toBe(404);
    } finally {
      await app.close();
    }
  });
  it("the stylesheet is cache-busted by content hash and unversioned files revalidate", async () => {
    const app = await server();
    try {
      const v = createHash("sha256")
        .update(readFileSync(resolve("../public/static/status.css")))
        .digest("hex")
        .slice(0, 16);
      const plain = await fetch(app.origin + "/static/status.css");
      expect(plain.status).toBe(200);
      expect(plain.headers.get("cache-control")).toBe("no-cache");
      const etag = plain.headers.get("etag");
      expect(etag).toMatch(/^"[0-9a-f]+-[0-9a-f]+"$/);
      const again = await fetch(app.origin + "/static/status.css", {
        headers: { "if-none-match": etag! },
      });
      expect(again.status).toBe(304);
      expect(await again.text()).toBe("");
      const pinned = await fetch(app.origin + "/static/status.css?v=" + v);
      expect(pinned.headers.get("cache-control")).toBe(
        "public, max-age=31536000, immutable",
      );
      expect(await pinned.text()).toBe(await plain.text());
      // A hash from another release (old markup mid-rollout) is never pinned.
      const other = await fetch(app.origin + "/static/status.css?v=0000");
      expect(other.headers.get("cache-control")).toBe("no-cache");
      const font = await fetch(
        app.origin + "/static/fonts/hanken-grotesk-latin-wght-normal.woff2",
      );
      expect(font.status).toBe(200);
      expect(font.headers.get("cache-control")).toBe("public, max-age=86400");
    } finally {
      await app.close();
    }
  });
  it("asset requests share the global bucket and spoofed XFF from an untrusted peer cannot reset it", async () => {
    const app = await server();
    try {
      const responses = await Promise.all(
        Array.from({ length: 75 }, (_, i) =>
          fetch(app.origin + "/_pub/version.json", {
            headers: { "x-forwarded-for": `198.51.100.${i + 1}` },
          }),
        ),
      );
      expect(responses.some((r) => r.status === 200)).toBe(true);
      expect(responses.some((r) => r.status === 429)).toBe(true);
      for (const r of responses.filter((r) => r.status === 429)) {
        expect(r.headers.get("retry-after")).toBeTruthy();
        expect(r.headers.get("x-frame-options")).toBe("DENY");
      }
    } finally {
      await app.close();
    }
  });
  it("API has its stricter bucket; integration errors retain JSON shape, cache policy and Bearer challenge", async () => {
    const app = await server();
    try {
      const unauth = await fetch(app.origin + "/api/nextao/v1/incidents");
      expect(unauth.status).toBe(401);
      expect(unauth.headers.get("www-authenticate")).toBe("Bearer");
      expect(unauth.headers.get("cache-control")).toBe("private, no-store");
      expect((await unauth.json()).error).toMatchObject({
        code: "unauthorized",
        retryable: false,
      });
      const responses = await Promise.all(
        Array.from({ length: 75 }, () =>
          fetch(app.origin + "/api/nextao/v1/incidents"),
        ),
      );
      expect(responses.some((r) => r.status === 429)).toBe(true);
      for (const r of responses.filter((r) => r.status === 429))
        expect((await r.json()).error).toMatchObject({
          code: "rate_limited",
          retryable: true,
        });
    } finally {
      await app.close();
    }
  });
  it("admin document and assets require a browser session, preserving the query return path", async () => {
    const app = await server();
    try {
      for (const path of [
        "/admin",
        "/admin/",
        "/admin/incidents?state=open",
        "/admin/_app/version.json",
      ]) {
        const r = await fetch(app.origin + path, { redirect: "manual" });
        expect(r.status).toBe(302);
        const location = new URL(r.headers.get("location")!, app.origin);
        expect(location.pathname).toBe("/auth/login");
        expect(location.searchParams.get("return_to")).toBe(path);
      }
    } finally {
      await app.close();
    }
  });
});

// Exercise the deployed CLI and built HTTP listener against the same disposable DB.
describe.skipIf(!enabled || !databaseEnabled)(
  "CLI-minted incident writer over HTTP",
  () => {
    const h = harness();
    it("creates only on its bound page, fixes reporter attribution, and cannot use admin routes", async () => {
      const page = await h.page("cli-writer"),
        other = await h.page("other");
      const reporter = { agentId: "sre-agent", name: "SRE" };
      const minted = await new Promise<{
        status: number | null;
        out: string;
        err: string;
      }>((done, reject) => {
        const child = spawn(
          process.execPath,
          [
            "--experimental-strip-types",
            resolve("../core/src/bin/status-admin.ts"),
            "token",
            "create",
            "--name",
            "HTTP writer",
            "--scope",
            "incident:write",
            "--page",
            page.slug,
            "--reporter-agent-id",
            reporter.agentId,
            "--reporter-name",
            reporter.name,
          ],
          {
            env: {
              ...process.env,
              DATABASE_URL: h.db().options.connectionString,
            },
          },
        );
        let out = "",
          err = "";
        child.stdout.on("data", (s) => {
          out += s;
        });
        child.stderr.on("data", (s) => {
          err += s;
        });
        child.on("error", reject);
        child.on("close", (status) => done({ status, out, err }));
      });
      // Keep the captured CLI secret out of assertion failure output.
      expect(minted.status, minted.err).toBe(0);
      const tokens =
        minted.out.match(/spat_p_[a-f0-9]{16}_[A-Za-z0-9_-]+/g) ?? [];
      expect(tokens.length).toBe(1);
      const app = await server(h.db().options.connectionString);
      const post = (pageId: string, key: string, override?: unknown) =>
        fetch(app.origin + "/api/nextao/v1/incidents", {
          method: "POST",
          headers: {
            authorization: `Bearer ${tokens[0]}`,
            "content-type": "application/json",
            "x-status-page-id": pageId,
            "idempotency-key": key,
          },
          body: JSON.stringify({
            title: "CLI-created incident",
            body: "Investigating",
            deliver_notifications: false,
            ...(override ? { reporter: override } : {}),
          }),
        });
      try {
        const created = await post(page.id, "cli-create");
        expect(created.status).toBe(201);
        const incident = (await created.json()).incident;
        expect(incident).toMatchObject({ page_id: page.id, reporter });
        expect(incident.updates[0]).toMatchObject({ reporter });
        const foreign = await post(other.id, "cli-foreign");
        expect(foreign.status).toBe(404);
        expect((await foreign.json()).error.code).toBe("not_found");
        const forged = await post(page.id, "cli-forged", {
          ...reporter,
          agentId: "someone-else",
        });
        expect(forged.status).toBe(403);
        expect((await forged.json()).error.code).toBe("actor_mismatch");
        for (const [method, path, payload] of [
          ["GET", "/api/v1/pages", undefined],
          ["POST", "/api/v1/pages", { slug: "forbidden", name: "Forbidden" }],
          [
            "POST",
            `/api/v1/pages/${page.id}/incidents`,
            { title: "Forbidden" },
          ],
        ] as const) {
          const response = await fetch(app.origin + path, {
            method,
            headers: {
              authorization: `Bearer ${tokens[0]}`,
              "content-type": "application/json",
            },
            ...(payload ? { body: JSON.stringify(payload) } : {}),
          });
          expect(response.status).toBe(401);
        }
        const count = async (sql: string, args: string[] = []) =>
          Number((await h.db().query(sql, args)).rows[0].count);
        expect(
          await count("SELECT count(*) FROM incidents WHERE page_id=$1", [
            other.id,
          ]),
        ).toBe(0);
        expect(
          await count("SELECT count(*) FROM incidents WHERE page_id=$1", [
            page.id,
          ]),
        ).toBe(1);
        expect(await count("SELECT count(*) FROM notification_outbox")).toBe(0);
      } finally {
        await app.close();
      }
    }, 30000);
  },
);

// A read credential follows the production CLI -> verifier -> HTTP routing path.
describe.skipIf(!enabled || !databaseEnabled)(
  "CLI-minted page reader over HTTP",
  () => {
    const h = harness();
    it("reads only its own page and cannot write, assert a reporter, or use admin routes", async () => {
      const page = await h.page("cli-reader"),
        other = await h.page("other");
      const incident = (
        await h
          .db()
          .query(
            "INSERT INTO incidents(page_id,title) VALUES($1,'Existing incident') RETURNING id",
            [page.id],
          )
      ).rows[0].id;
      const foreignIncident = (
        await h
          .db()
          .query(
            "INSERT INTO incidents(page_id,title) VALUES($1,'Foreign incident') RETURNING id",
            [other.id],
          )
      ).rows[0].id;
      const minted = await new Promise<{
        status: number | null;
        out: string;
        err: string;
      }>((done, reject) => {
        const child = spawn(
          process.execPath,
          [
            "--experimental-strip-types",
            resolve("../core/src/bin/status-admin.ts"),
            "token",
            "create",
            "--name",
            "HTTP reader",
            "--scope",
            "read",
            "--page",
            page.slug,
          ],
          {
            env: {
              ...process.env,
              DATABASE_URL: h.db().options.connectionString,
            },
          },
        );
        let out = "",
          err = "";
        child.stdout.on("data", (s) => {
          out += s;
        });
        child.stderr.on("data", (s) => {
          err += s;
        });
        child.on("error", reject);
        child.on("close", (status) => done({ status, out, err }));
      });
      expect(minted.status, minted.err).toBe(0);
      const tokens =
        minted.out.match(/spat_p_[a-f0-9]{16}_[A-Za-z0-9_-]+/g) ?? [];
      expect(tokens.length).toBe(1);
      expect(minted.out.includes("not yet accepted")).toBe(false);
      const app = await server(h.db().options.connectionString);
      const request = (
        pageId: string,
        path: string,
        method = "GET",
        payload?: unknown,
      ) =>
        fetch(app.origin + path, {
          method,
          headers: {
            authorization: `Bearer ${tokens[0]}`,
            "x-status-page-id": pageId,
            "content-type": "application/json",
            "idempotency-key": "reader-must-not-write",
          },
          ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        });
      try {
        // Keep this below the production API bucket capacity (60 requests).
        for (const path of [
          "/incidents",
          `/incidents/${incident}`,
          "/maintenances",
        ]) {
          const response = await request(page.id, "/api/nextao/v1" + path);
          expect(response.status).toBe(200);
          expect((await response.json()).page_id).toBe(page.id);
        }
        const foreign = await request(other.id, "/api/nextao/v1/incidents");
        expect(foreign.status).toBe(404);
        expect((await foreign.json()).error.code).toBe("not_found");
        const foreignResource = await request(
          page.id,
          `/api/nextao/v1/incidents/${foreignIncident}`,
        );
        expect(foreignResource.status).toBe(404);
        expect((await foreignResource.json()).error.code).toBe("not_found");
        for (const path of [
          "/incidents",
          `/incidents/${incident}/updates`,
          "/incidents/invalid/updates",
        ]) {
          const denied = await request(
            page.id,
            "/api/nextao/v1" + path,
            "POST",
            {
              title: "Forbidden",
              body: "Forbidden",
              status: "resolved",
              deliver_notifications: true,
              reporter: { agentId: "forged", name: "SRE" },
            },
          );
          expect(denied.status).toBe(403);
          expect((await denied.json()).error.code).toBe("insufficient_scope");
        }
        for (const method of ["GET", "POST"])
          expect(
            (
              await request(
                page.id,
                "/api/v1/pages",
                method,
                method === "POST"
                  ? { slug: "forbidden", name: "Forbidden" }
                  : undefined,
              )
            ).status,
          ).toBe(401);
        const count = async (table: string) =>
          Number(
            (await h.db().query(`SELECT count(*) FROM ${table}`)).rows[0].count,
          );
        expect(await count("incidents")).toBe(2);
        for (const table of [
          "incident_updates",
          "incident_api_idempotency",
          "notification_outbox",
          "audit_log",
        ])
          expect(await count(table)).toBe(0);
        expect(
          (
            await h
              .db()
              .query("SELECT status,reporter FROM incidents WHERE id=$1", [
                incident,
              ])
          ).rows[0],
        ).toEqual({ status: "investigating", reporter: null });
      } finally {
        await app.close();
      }
    }, 30000);
  },
);

// web-dev/status-page#28: after cutover the bare host must land on the public page.
describe.skipIf(!enabled || !databaseEnabled)("root page", () => {
  const h = harness();
  it("server-renders paged/filterable history and native month/update disclosures on root and secondary pages", async () => {
    const p = await h.page("history-root"), secondary = await h.page("secondary-history");
    const c = await h.component(p.id, "Public API");
    for (let n = 0; n < 4; n++) {
      const id = (await h.db().query(`INSERT INTO incidents(page_id,title,status,started_at,resolved_at)
        VALUES($1,$2,'resolved',now()-interval '1 hour',now()) RETURNING id`, [p.id, `History entry ${n}`])).rows[0].id;
      await h.db().query(`INSERT INTO incident_updates(page_id,incident_id,status,body,created_at)
        VALUES($1,$2,'investigating','Looking into it',now()-interval '1 hour'),($1,$2,'resolved','Recovered',now())`, [p.id, id]);
      if (n === 0) await h.db().query("INSERT INTO incident_components(page_id,incident_id,component_id) VALUES($1,$2,$3)", [p.id, id, c]);
    }
    await h.db().query(`INSERT INTO incidents(page_id,title,status,started_at,resolved_at)
      VALUES($1,'Old history','resolved',now()-interval '1 year',now()-interval '1 year')`, [p.id]);
    const app = await server(h.db().options.connectionString!, { STATUS_PAGE_ROOT_SLUG: p.slug });
    try {
      const body = await (await fetch(app.origin + "/history")).text();
      expect((body.match(/class="history-month"/g) || []).length).toBe(3);
      expect(body).toContain("Show all 4 entries");
      expect(body).toMatch(/<details class="ha-month-more[^>]*><summary/);
      // Only three articles precede the closed month disclosure. The fourth
      // stays in the native <details>, so this works before hydration too.
      expect((body.split('<details class="ha-month-more')[0].match(/<article /g) || []).length).toBe(3);
      expect(body).toContain("Show all 2 updates");
      expect(body).toMatch(/<details class="ha-disclosure[^>]*><summary/);
      expect(body).toContain("Recovered");
      expect(body).toContain('method="GET"');
      expect(body).toContain('name="component"');
      expect(body).toContain("Apply filter");
      expect(body).toContain('aria-current="page">Incidents</a>');
      const filtered = await (await fetch(`${app.origin}/history?page=1&component=${c}`)).text();
      expect((filtered.match(/<article /g) || []).length).toBe(1);
      expect(filtered).toContain(`href="/history?page=2&amp;component=${c}"`);
      expect(filtered).toContain(`value="${c}" selected`);
      const older = await (await fetch(app.origin + "/history?page=2")).text();
      expect(older).toContain("Page 2 of 5");
      expect(older).toContain('href="/history?page=1"');
      const clamped = await (await fetch(app.origin + "/history?page=99999")).text();
      expect(clamped).toContain("Page 5 of 5");
      expect(clamped).toContain("History starts");
      expect((await fetch(app.origin + "/history?component=missing")).status).toBe(404);
      const moved = await fetch(`${app.origin}/${p.slug}/history?page=2&component=${c}`, { redirect: "manual" });
      expect(moved.status).toBe(301);
      expect(moved.headers.get("location")).toBe(`/history?page=2&component=${c}`);
      const empty = await (await fetch(`${app.origin}/${secondary.slug}/history`)).text();
      expect((empty.match(/No incidents reported for this month/g) || []).length).toBe(3);
      expect(empty).toContain('action="/secondary-history/history"');
    } finally {
      await app.close();
    }
  });
  it("serves the configured page at / without its slug and moves old slug links", async () => {
    const page = await h.page();
    const incident = (
      await h
        .db()
        .query(
          "INSERT INTO incidents(page_id,title) VALUES($1,'root incident') RETURNING id",
          [page.id],
        )
    ).rows[0].id;
    const url = h.db().options.connectionString!;
    const configured = await server(url, { STATUS_PAGE_ROOT_SLUG: page.slug });
    try {
      for (const method of ["GET", "HEAD"]) {
        const r = await fetch(configured.origin + "/", {
          method,
          redirect: "manual",
        });
        expect(r.status).toBe(200);
      }
      const home = await (await fetch(configured.origin + "/")).text();
      expect(home).toContain('id="classic-main"');
      expect(home).toContain(page.slug);
      const alternate = await (await fetch(configured.origin + "/?view=custom")).text();
      expect(alternate).toContain('id="classic-main"');
      expect(alternate).not.toContain('Custom view');
      expect((await fetch(configured.origin + "/__data.json")).status).toBe(
        200,
      );
      expect(
        (await fetch(configured.origin + "/", { method: "POST" })).status,
      ).toBe(405);
      const detail = await fetch(configured.origin + "/incidents/" + incident, {
        redirect: "manual",
      });
      expect(detail.status).toBe(200);
      const body = await detail.text();
      expect(body).toContain('href="/"');
      expect(body).not.toContain(`href="/${page.slug}`);
      const moved = [
        ["/" + page.slug, "/"],
        ["/" + page.slug + "/", "/"],
        [
          `/${page.slug}/incidents/${incident}?a=1`,
          `/incidents/${incident}?a=1`,
        ],
        [`/${page.slug}/history`, "/history"],
      ];
      await h
        .db()
        .query(
          "UPDATE incidents SET status='resolved',resolved_at=now() WHERE id=$1",
          [incident],
        );
      const history = await fetch(configured.origin + "/history", {
        redirect: "manual",
      });
      expect(history.status).toBe(200);
      const listed = await history.text();
      expect(listed).toContain(`href="/incidents/${incident}"`);
      expect(listed).toContain("root incident");
      // The subscribe UI stays off until mail is really delivered.
      expect(home).not.toContain('href="/subscribe"');
      expect(home).toContain('href="/history.rss"');
      for (const [from, to] of moved) {
        const r = await fetch(configured.origin + from, { redirect: "manual" });
        expect(r.status).toBe(301);
        expect(r.headers.get("location")).toBe(to);
      }
    } finally {
      await configured.close();
    }
    const unset: Record<string, string>[] = [
      {},
      { STATUS_PAGE_ROOT_SLUG: "no-such-page" },
    ];
    for (const extra of unset) {
      const app = await server(url, extra);
      try {
        const r = await fetch(app.origin + "/", { redirect: "manual" });
        expect(r.status).toBe(404);
        expect(await r.text()).toBe("");
        expect(
          (await fetch(app.origin + "/" + page.slug, { redirect: "manual" }))
            .status,
        ).toBe(200);
        const old = await fetch(
          `${app.origin}/${page.slug}/incidents/${incident}`,
          { redirect: "manual" },
        );
        expect(old.status).toBe(200);
        expect(await old.text()).toContain(`href="/${page.slug}"`);
        expect(
          (
            await fetch(app.origin + "/incidents/" + incident, {
              redirect: "manual",
            })
          ).status,
        ).toBe(404);
      } finally {
        await app.close();
      }
    }
  });
});


describe.skipIf(!enabled || !databaseEnabled)("public API/feed HTTP responses", () => {
  const h = harness();
  it("serves root and secondary pages anonymously with GET/HEAD headers and public-only head discovery", async () => {
    const a = await h.page("public-root"), b = await h.page("secondary");
    await h.call(`/api/v1/pages/${a.id}/incidents`, "POST", { title: "Root incident", body: "Investigating" });
    const app = await server(h.db().options.connectionString, {
      STATUS_PAGE_ROOT_SLUG: a.slug, STATUS_PAGE_PUBLIC_URL: "https://configured.example",
    });
    try {
      for (const base of ["", "/secondary"]) {
        for (const tail of ["api/v2/summary.json", "api/v2/status.json", "api/v2/components.json", "api/v2/incidents.json", "api/v2/incidents/unresolved.json", "api/v2/scheduled-maintenances.json", "api/v2/scheduled-maintenances/upcoming.json", "api/v2/scheduled-maintenances/active.json", "history.rss", "history.atom"]) {
          const response = await fetch(app.origin + base + "/" + tail, {
            headers: { cookie: "malformed=session", authorization: "Bearer invalid", origin: "https://reader.example" },
          });
          expect(response.status).toBe(200);
          expect(response.headers.get("access-control-allow-origin")).toBe("*");
          expect(response.headers.get("cache-control")).toBe("public, max-age=15");
          expect(response.headers.getSetCookie()).toHaveLength(0);
          const type = tail.endsWith(".rss") ? "application/rss+xml" : tail.endsWith(".atom") ? "application/atom+xml" : "application/json";
          expect(response.headers.get("content-type")).toBe(type + "; charset=utf-8");
          const body = await response.text();
          expect(body).toContain("https://configured.example" + base);
          expect(body.includes("Root incident")).toBe(base === "" && (tail.includes("summary") || tail.includes("incidents") || !tail.endsWith("json")));
          const head = await fetch(app.origin + base + "/" + tail, { method: "HEAD" });
          expect(head.status).toBe(200);
          expect(await head.text()).toBe("");
          for (const header of ["content-type", "cache-control", "access-control-allow-origin"])
            expect(head.headers.get(header)).toBe(response.headers.get(header));
        }
        // The page is precompressed once and its CSP pins scripts by hash (#44); fetch decodes br and gzip.
        const page = await fetch(app.origin + (base || "/"), { headers: { "accept-encoding": "br, gzip" } });
        expect(page.headers.get("content-encoding")).toBe("br");
        const gz = await fetch(app.origin + (base || "/"));
        expect(gz.headers.get("content-encoding")).toBe("gzip");
        expect(page.headers.get("vary")).toContain("Accept-Encoding");
        expect(page.headers.get("content-security-policy")).toContain("'sha256-");
        expect(page.headers.get("content-security-policy")).not.toContain("nonce-");
        const plain = await fetch(app.origin + (base || "/"), { headers: { "accept-encoding": "identity" } });
        expect(plain.headers.get("content-encoding")).toBeNull();
        const html = await page.text();
        expect(await plain.text()).toBe(html);
        expect(await gz.text()).toBe(html);
        const head = html.split("</head>")[0];
        expect(head).toContain(`type="application/rss+xml"`);
        expect(head).toContain(`href="${base}/history.rss"`);
        expect(head).toContain(`href="${base}/history.atom"`);
        const body = html.split("</head>")[1];
        expect(body).toContain(`href="${base}/history.rss"`);
        expect(body).toContain(`href="${base}/history.atom"`);
      }
      expect((await fetch(app.origin + "/missing/api/v2/summary.json")).status).toBe(404);
      const admin = await fetch(app.origin + "/admin", { redirect: "manual" });
      expect(await admin.text()).not.toContain("history.rss");
    } finally { await app.close(); }
  });
});

// The admin's start script is inline: without its hash in the policy the page stays blank.
describe.skipIf(!enabled || !databaseEnabled)("admin document", () => {
  const h = harness();
  it("lets exactly its own start script run", async () => {
    await h.db().query("INSERT INTO admin_users (user_id, is_admin) VALUES ('admin-1', true)");
    const session = { sub: "admin-1", epoch: 0, exp: Math.floor(Date.now() / 1000) + 600 };
    const cookie = set_cookie(sign(session, Buffer.alloc(32, 3)));
    const app = await server(h.db().options.connectionString!);
    try {
      const r = await fetch(app.origin + "/admin", { headers: { cookie: cookie.split(";")[0]! }, redirect: "manual" });
      expect(r.status).toBe(200);
      const scripts = [...(await r.text()).matchAll(/<script>([\s\S]*?)<\/script>/g)];
      expect(scripts).toHaveLength(1);
      const hash = createHash("sha256").update(scripts[0]![1]!).digest("base64");
      const policy = r.headers.get("content-security-policy")!;
      expect(policy).toContain(`script-src 'self' 'sha256-${hash}';`);
      expect(policy).toContain("frame-ancestors 'none'");
      expect(r.headers.get("cache-control")).toBeNull();
      const asset = /\/admin\/_app\/immutable\/entry\/start[^"]+/.exec(scripts[0]![1]!)![0];
      const file = await fetch(app.origin + asset, { headers: { cookie: cookie.split(";")[0]! } });
      expect(file.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    } finally {
      await app.close();
    }
  });
});

// web-dev/status-page#47: web never migrates; readiness waits for the deploy step.
describe.skipIf(!enabled || !databaseEnabled)("schema readiness", () => {
  const h = harness();
  it("is ready on a current schema and 503 while the newest migration is missing", async () => {
    const app = await server(h.db().options.connectionString!);
    try {
      const ready = await fetch(app.origin + "/readyz");
      expect(await ready.text()).toBe("ready");
      expect(ready.status).toBe(200);
      await h.db().query("DELETE FROM _sqlx_migrations WHERE version = (SELECT max(version) FROM _sqlx_migrations)");
      const behind = await fetch(app.origin + "/readyz");
      expect(behind.status).toBe(503);
      expect(await behind.text()).toBe("schema behind");
      expect((await fetch(app.origin + "/healthz")).status).toBe(200);
    } finally {
      await app.close();
    }
  });
});

it.runIf(enabled)("private reader deployment redirects documents and protects feeds, data and streams", async () => {
  const app = await server(undefined, {STATUS_PAGE_PRIVATE_VIEWERS:'["reader"]'});
  try {
    const doc = await fetch(app.origin + "/demo/history", {headers:{accept:"text/html"},redirect:"manual"});
    expect(doc.status).toBe(303);
    expect(doc.headers.get("location")).toBe("/auth/login?return_to=%2Fdemo%2Fhistory");
    for (const path of ["/demo/__data.json", "/api/v2/summary.json", "/demo/history.rss",
      "/history.atom", "/versions/classic", "/sse/page/demo", "/api/v1/subscribe"]) {
      const res = await fetch(app.origin + path, {redirect:"manual"});
      expect(res.status,path).toBe(401);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(res.headers.get("access-control-allow-origin"), path).toBeNull();
    }
    expect((await fetch(app.origin+"/healthz")).status).toBe(200);
  } finally { await app.close(); }
});
