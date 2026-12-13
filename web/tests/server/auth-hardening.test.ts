import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256_hex } from "@status-page/core/api_token";
import type { Queryable } from "../../src/lib/server/db";
import { require_principal } from "../../src/lib/server/auth";
// The actor a global admin resolves to; non-admin access is in page-roles tests.
const require_admin = async (...a: Parameters<typeof require_principal>) => (await require_principal(...a)).actor;
import { admin } from "../../src/lib/server/admin";
import { oidc } from "../../src/lib/server/oidc";
import { set_cookie, sign } from "../../src/lib/server/session";

const origin = "https://status.example";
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
const pool = () =>
  ({
    query: vi.fn().mockResolvedValue({
      rows: [{ user_id: "operator", is_admin: true, session_epoch: 0 }],
    }),
  }) as unknown as Queryable;
const request = (method: string, headers: Record<string, string> = {}) =>
  new Request("http://internal:3000/api/v1/pages", {
    method,
    headers: { cookie, ...headers },
  });

beforeEach(() => {
  vi.stubEnv("STATUS_PAGE_SESSION_KEY", "03".repeat(32));
  vi.stubEnv("STATUS_PAGE_ADMIN_TOKEN", "test-service-bearer");
  vi.stubEnv("STATUS_PAGE_OIDC_ISSUER", "https://gitlab.example");
  vi.stubEnv("STATUS_PAGE_OIDC_CLIENT_ID", "test");
  vi.stubEnv("STATUS_PAGE_OIDC_CLIENT_SECRET", "test-secret");
  vi.stubEnv("STATUS_PAGE_OIDC_REDIRECT_URI", origin + "/auth/callback");
});
afterEach(() => vi.unstubAllEnvs());

describe("session cookie writes", () => {
  it.each(["POST", "PUT", "PATCH", "DELETE"])(
    "checks the configured public origin for %s",
    async (method) => {
      const db = pool();
      for (const headers of [
        {},
        { origin: "https://evil.example" },
        { origin: "null" },
        { origin: "http://internal:3000" },
        { "sec-fetch-site": "same-site" },
        { "sec-fetch-site": "cross-site" },
        { origin: "https://evil.example", "sec-fetch-site": "same-origin" },
        { origin: "null", "sec-fetch-site": "same-origin" },
        { origin: "https://evil.example", authorization: "Bearer invalid" },
      ] as Record<string, string>[]) {
        await expect(
          require_admin(db, request(method, headers)),
        ).rejects.toMatchObject({ status: 403 });
      }
      for (const headers of [
        { origin },
        { "sec-fetch-site": "same-origin" },
      ] as Record<string, string>[]) {
        expect(await require_admin(db, request(method, headers))).toBe(
          "operator",
        );
      }
    },
  );

  it.each([undefined, "application/json", "application/octet-stream"])(
    "rejects cross-origin notification POSTs with content type %s",
    async (contentType) => {
      for (const action of ["retry", "cancel"]) {
        const db = pool();
        await expect(
          admin(
            db,
            new Request(
              origin +
                `/api/v1/notifications/11111111-1111-4111-8111-111111111111/${action}`,
              {
                method: "POST",
                headers: {
                  cookie,
                  origin: "https://evil.example",
                  ...(contentType ? { "content-type": contentType } : {}),
                },
                ...(contentType ? { body: "{}" } : {}),
              },
            ),
          ),
        ).rejects.toMatchObject({ status: 403 });
        expect(
          vi
            .mocked(db.query)
            .mock.calls.every(([sql]) => String(sql).startsWith("SELECT")),
        ).toBe(true);
      }
    },
  );

  it("same-origin cookie requests reach normal admin validation", async () => {
    for (const headers of [
      { origin },
      { "sec-fetch-site": "same-origin" },
    ] as Record<string, string>[]) {
      await expect(
        admin(
          pool(),
          new Request(origin + "/api/v1/pages", {
            method: "POST",
            headers: { cookie, ...headers, "content-type": "application/json" },
            body: "{}",
          }),
        ),
      ).rejects.toMatchObject({ status: 422 });
    }
  });

  it("does not require Origin on safe session reads", async () => {
    expect(await require_admin(pool(), request("GET"))).toBe("operator");
  });

  it("allows the env bearer without Origin, even alongside a live cookie", async () => {
    const db = pool();
    expect(
      await require_admin(
        db,
        request("POST", { authorization: "Bearer test-service-bearer" }),
      ),
    ).toBe("token:service");
    expect(db.query).not.toHaveBeenCalled();
  });
});

describe("persisted admin bearer scope", () => {
  it.each([null, "11111111-1111-4111-8111-111111111111"])(
    "grants global admin only when page_id is null: %s",
    async (page_id) => {
      const db = pool();
      vi.mocked(db.query).mockResolvedValue({
        rows: [
          {
            id: "token-id",
            ident: "test",
            scope: "admin",
            page_id,
            secret_hash: sha256_hex("secret"),
            revoked_at: null,
            expires_at: null,
          },
        ],
      } as never);
      const req = new Request(origin + "/api/v1/pages", {
        method: "POST",
        headers: { authorization: "Bearer spat_p_test_secret" },
      });
      if (page_id === null)
        expect(await require_admin(db, req)).toBe("token:test");
      else
        await expect(require_admin(db, req)).rejects.toMatchObject({
          status: 401,
        });
    },
  );
});

describe("logout revocation", () => {
  it.each([undefined, "application/json", "application/octet-stream"])(
    "same-origin logout with content type %s revokes the cookie and returns 204",
    async (contentType) => {
      const db = pool();
      const response = (await oidc(
        db,
        new Request(origin + "/auth/logout", {
          method: "POST",
          headers: {
            cookie,
            origin,
            ...(contentType ? { "content-type": contentType } : {}),
          },
          ...(contentType ? { body: "{}" } : {}),
        }),
      ))!;
      expect(response.status).toBe(204);
      expect(db.query).toHaveBeenCalledWith(
        expect.stringContaining("UPDATE admin_users"),
        ["operator", 0],
      );
      expect(response.headers.getSetCookie()).toHaveLength(2);
    },
  );

  it("returns 503 and clears both cookies when the epoch update fails", async () => {
    const db = pool();
    vi.mocked(db.query).mockRejectedValue(new Error("database unavailable"));
    const response = (await oidc(
      db,
      new Request(origin + "/auth/logout", {
        method: "POST",
        headers: { cookie, origin },
      }),
    ))!;
    expect(response.status).toBe(503);
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining("UPDATE admin_users"),
      ["operator", 0],
    );
    expect(response.headers.getSetCookie()).toHaveLength(2);
    expect(
      response.headers.getSetCookie().every((c) => c.includes("Max-Age=0")),
    ).toBe(true);
  });

  it("rejects cross-origin logout before revoking cookies", async () => {
    const db = pool();
    await expect(
      oidc(
        db,
        new Request(origin + "/auth/logout", {
          method: "POST",
          headers: { cookie, origin: "null" },
        }),
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(db.query).not.toHaveBeenCalled();
  });
});
