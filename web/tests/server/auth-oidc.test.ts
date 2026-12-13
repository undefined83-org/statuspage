import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  it,
  expect,
  vi,
} from "vitest";
import { createHmac, generateKeyPairSync, sign as rsaSign } from "node:crypto";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { z } from "zod";
import { counters } from "../../src/lib/server/auth-counters";
import { sealer } from "@undefined83/auth";
import type { Queryable } from "../../src/lib/server/db";
import { oidc, FLOW_COOKIE } from "../../src/lib/server/oidc";
import { sign, verify, set_cookie } from "../../src/lib/server/session";
import { require_principal } from "../../src/lib/server/auth";
// The actor a global admin resolves to; non-admin access is in page-roles tests.
const require_admin = async (...a: Parameters<typeof require_principal>) => (await require_principal(...a)).actor;
const key = Buffer.alloc(32, 3);
const defaultTokenEndpoint = "https://gitlab.example/oauth/token";
// RFC 6749 §4.1.3 with PKCE and the SDK's form-based client authentication.
const tokenRequestSchema = z.object({
  grant_type: z.literal("authorization_code"),
  code: z.string().min(1),
  redirect_uri: z.url(),
  client_id: z.string().min(1),
  client_secret: z.string().min(1),
  code_verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
});

function tokenExchange(
  url: string,
  reply: (body: z.infer<typeof tokenRequestSchema>) => Response,
) {
  return http.post(url, async ({ request }) => {
    const contentType = request.headers.get("content-type")?.split(";")[0];
    if (contentType !== "application/x-www-form-urlencoded")
      return HttpResponse.json({ error: "invalid_request" }, { status: 415 });

    const form = await request.formData().catch(() => null);
    const body = tokenRequestSchema.safeParse(form && Object.fromEntries(form));
    if (!body.success)
      return HttpResponse.json({ error: "invalid_request" }, { status: 400 });
    return reply(body.data);
  });
}

const server = setupServer();
const networkRequest = vi.fn<(url: string) => void>();
server.events.on("request:start", ({ request }) => networkRequest(request.url));

beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterAll(() => server.close());

const db = () =>
  ({
    query: vi.fn().mockRejectedValue(new Error("unexpected database call")),
  }) as unknown as Queryable;
function request(
  path: string,
  method = "GET",
  headers: Record<string, string> = {},
) {
  return new Request("https://status.example" + path, { method, headers });
}
beforeEach(() => {
  vi.stubEnv("STATUS_PAGE_SESSION_KEY", key.toString("hex"));
  vi.stubEnv("STATUS_PAGE_OIDC_ISSUER", "https://gitlab.example");
  vi.stubEnv("STATUS_PAGE_OIDC_CLIENT_ID", "status-page");
  vi.stubEnv("STATUS_PAGE_OIDC_CLIENT_SECRET", "test-client-secret");
  vi.stubEnv(
    "STATUS_PAGE_OIDC_REDIRECT_URI",
    "https://status.example/auth/callback",
  );
  vi.stubEnv("STATUS_PAGE_ADMIN_TOKEN", "test-admin-token");
});
afterEach(() => {
  server.resetHandlers();
  networkRequest.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
describe("api/tests/oidc_login.rs", () => {
  it("login_redirects_to_idp_and_sets_flow_cookie", async () => {
    const pool = db(),
      r = (await oidc(pool, request("/auth/login")))!;
    expect(r.status).toBe(302);
    const url = new URL(r.headers.get("location")!);
    expect(url.origin + url.pathname).toBe(
      "https://gitlab.example/oauth/authorize",
    );
    expect(url.searchParams.get("response_mode")).toBe("query");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("client_id")).toBe("status-page");
    const cookie = r.headers.getSetCookie()[0];
    expect(cookie).toMatch(/^__Host-sp_oauth=/);
    for (const attr of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/"])
      expect(cookie).toContain(attr);
    expect(pool.query).not.toHaveBeenCalled();
  });
  it.each([
    "/auth/callback?code=abc&state=xyz",
    "/auth/callback?error=access_denied&error_description=nope",
  ])("callback rejection clears stale flow cookie: %s", async (path) => {
    const pool = db(),
      r = (await oidc(pool, request(path)))!;
    expect(r.status).toBe(400);
    expect(await r.text()).toBe("login failed");
    expect(r.headers.getSetCookie()).toEqual([
      `${FLOW_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
    ]);
    expect(pool.query).not.toHaveBeenCalled();
  });
  it("logout_without_cookie_clears_both_cookies", async () => {
    const pool = db(),
      r = (await oidc(pool, request("/auth/logout", "POST")))!;
    expect(r.status).toBe(204);
    expect(r.headers.getSetCookie()).toHaveLength(2);
    expect(r.headers.getSetCookie().every((c) => c.includes("Max-Age=0"))).toBe(
      true,
    );
    expect(pool.query).not.toHaveBeenCalled();
  });
  it("callback rejects mismatched state and fragment-only state/code without an exchange", async () => {
    for (const variant of ["mismatch", "fragment state", "fragment code"]) {
      const login = (await oidc(db(), request("/auth/login")))!;
      const cookie = login.headers.getSetCookie()[0].split(";")[0];
      const state = new URL(login.headers.get("location")!).searchParams.get(
        "state",
      );
      const path =
        variant === "mismatch"
          ? "/auth/callback?code=code&state=other"
          : variant === "fragment state"
            ? `/auth/callback?code=code#state=${state}`
            : `/auth/callback?state=${state}#code=code`;
      const r = (await oidc(db(), request(path, "GET", { cookie })))!;
      expect(r.status).toBe(400);
      expect(r.headers.getSetCookie()[0]).toContain("Max-Age=0");
    }
    expect(networkRequest).not.toHaveBeenCalled();
  });
  it.each([
    ["disabled", "STATUS_PAGE_OIDC_CLIENT_ID", "", 404],
    ["invalid key", "STATUS_PAGE_SESSION_KEY", "short", 404],
    ["invalid endpoint", "STATUS_PAGE_OIDC_TOKEN_ENDPOINT", "invalid", 500],
    [
      "normalized redirect",
      "STATUS_PAGE_OIDC_REDIRECT_URI",
      "https://STATUS.example/auth/callback",
      500,
    ],
  ] as const)(
    "clears the callback cookie with %s configuration",
    async (_, env, value, status) => {
      vi.stubEnv(env, value);
      const pool = db();
      const response = (await oidc(pool, request("/auth/callback")))!;
      expect(response.status).toBe(status);
      expect(await response.text()).toBe("");
      expect(response.headers.getSetCookie()).toEqual([
        `${FLOW_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
      ]);
      expect(pool.query).not.toHaveBeenCalled();
    },
  );
  it("honours explicit endpoints and the exact configured redirect URI", async () => {
    const redirect =
      "https://status.example:8443/auth/callback?client=status%2Fpage";
    vi.stubEnv("STATUS_PAGE_OIDC_REDIRECT_URI", redirect);
    vi.stubEnv(
      "STATUS_PAGE_OIDC_AUTHORIZE_ENDPOINT",
      "https://identity.example/authorize",
    );
    vi.stubEnv(
      "STATUS_PAGE_OIDC_TOKEN_ENDPOINT",
      "https://identity.example/token",
    );
    vi.stubEnv("STATUS_PAGE_OIDC_JWKS_URI", "https://identity.example/keys");
    const r = (await oidc(db(), request("/auth/login")))!;
    const target = new URL(r.headers.get("location")!);
    expect(target.origin + target.pathname).toBe(
      "https://identity.example/authorize",
    );
    expect(target.searchParams.get("redirect_uri")).toBe(redirect);
    expect(target.searchParams.get("scope")).toBe("openid profile email");
  });
  it.each([
    "https://STATUS.example/auth/callback",
    "https://status.example:443/auth/callback",
    "https://status.example/a/../auth/callback",
  ])("refuses redirect URI normalization: %s", async (redirect) => {
    vi.stubEnv("STATUS_PAGE_OIDC_REDIRECT_URI", redirect);
    await expect(oidc(db(), request("/auth/login"))).rejects.toThrow(
      "must round-trip exactly",
    );
  });
  it("trims surrounding whitespace from the redirect URI, as before", async () => {
    vi.stubEnv(
      "STATUS_PAGE_OIDC_REDIRECT_URI",
      " https://status.example/auth/callback\n",
    );
    const response = await oidc(db(), request("/auth/login"));
    expect(response?.status).toBe(302);
    expect(
      new URL(response!.headers.get("location")!).searchParams.get(
        "redirect_uri",
      ),
    ).toBe("https://status.example/auth/callback");
  });
  it.each([
    ["denied", 400, "provider_denied"],
    ["provider error", 400, "provider_error"],
    ["mismatch", 400, "invalid_login_state"],
    ["expired", 400, "login_expired"],
    ["tampered", 400, "invalid_login_state"],
    ["duplicate cookie", 400, "invalid_login_state"],
    ["duplicate state", 400, "invalid_login_state"],
    ["duplicate code", 400, "invalid_login_state"],
    ["token refused", 502, "login_failed"],
    ["token unavailable", 502, "provider_unavailable"],
    ["token transport", 502, "provider_unavailable"],
    ["token malformed", 502, "provider_response_invalid"],
    ["id token missing", 502, "id_token_missing"],
  ] as const)(
    "keeps callback failure response for %s",
    async (kind, status, code) => {
      const pool = db();
      const login = (await oidc(pool, request("/auth/login")))!;
      const raw = login.headers.getSetCookie()[0].split(";")[0];
      const state = new URL(login.headers.get("location")!).searchParams.get(
        "state",
      )!;
      let cookie = raw,
        query = new URLSearchParams({ code: "code", state });
      let tokenResponse: Response | undefined;
      const count = vi.spyOn(counters, "count");
      switch (kind) {
        case "denied":
          query.set("error", "access_denied");
          break;
        case "provider error":
          query.set("error", "server_error");
          break;
        case "mismatch":
          query.set("state", "other");
          break;
        case "expired": {
          const box = sealer(key.toString("hex"), "flow");
          const saved = box.open(raw.slice(raw.indexOf("=") + 1)) as Record<
            string,
            unknown
          >;
          cookie = `${FLOW_COOKIE}=${box.seal({ ...saved, e: 0 })}`;
          break;
        }
        case "tampered":
          cookie += "x";
          break;
        case "duplicate cookie":
          cookie += "; " + raw;
          break;
        case "duplicate state":
          query.append("state", state);
          break;
        case "duplicate code":
          query.append("code", "other");
          break;
        case "token refused":
          tokenResponse = HttpResponse.json({}, { status: 401 });
          break;
        case "token unavailable":
          tokenResponse = HttpResponse.json({}, { status: 503 });
          break;
        case "token transport":
          tokenResponse = HttpResponse.error();
          break;
        case "token malformed":
          tokenResponse = HttpResponse.text("not JSON");
          break;
        case "id token missing":
          tokenResponse = HttpResponse.json({ access_token: "access" });
          break;
      }
      if (tokenResponse) {
        const response = tokenResponse;
        server.use(tokenExchange(defaultTokenEndpoint, () => response));
      }
      const response = (await oidc(
        pool,
        request("/auth/callback?" + query, "GET", { cookie }),
      ))!;
      expect(response.status).toBe(status);
      expect(await response.text()).toBe("login failed");
      expect(response.headers.getSetCookie()).toEqual([
        `${FLOW_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
      ]);
      expect(pool.query).not.toHaveBeenCalled();
      if (status === 400) expect(networkRequest).not.toHaveBeenCalled();
      expect(count.mock.calls).toEqual([[`login.callback.${code}`]]);
    },
  );
  it("clears the flow cookie even for a callback method rejection", async () => {
    const response = (await oidc(db(), request("/auth/callback", "POST")))!;
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET,HEAD");
    expect(response.headers.getSetCookie()[0]).toContain("Max-Age=0");
  });
  it.each([
    [
      "name",
      {
        name: "Operator",
        preferred_username: "operator",
        nickname: "Nick",
        email: "operator@example.test",
      },
      "Operator",
      false,
    ],
    [
      "preferred_username",
      { preferred_username: "operator", nickname: "Nick" },
      "operator",
      false,
    ],
    ["nickname only", { nickname: "Nick" }, null, false],
    ["throwing counter", { name: "Operator" }, "Operator", false],
    ["database failure", { name: "Operator" }, "Operator", true],
  ] as const)(
    "RS256 exchange preserves profile input and callback cookies: %s",
    async (label, profile, expectedName, databaseFailure) => {
      const count = vi.spyOn(counters, "count");
      if (label === "throwing counter")
        count.mockImplementation(() => { throw new Error("sink unavailable"); });
      const pool = db(),
        query = vi.mocked(pool.query);
      query.mockResolvedValue({
        rows: [{ user_id: "user", session_epoch: 2 }],
      } as never);
      const tokenEndpoint = "https://identity.example/token";
      vi.stubEnv("STATUS_PAGE_OIDC_TOKEN_ENDPOINT", tokenEndpoint);
      const jwksUri =
        "https://identity.example/keys?case=" + encodeURIComponent(label);
      vi.stubEnv("STATUS_PAGE_OIDC_JWKS_URI", jwksUri);
      if (databaseFailure)
        query.mockRejectedValue(new Error("database unavailable"));
      const login = (await oidc(
        pool,
        request("/auth/login?return_to=%2Fadmin%2Fincidents%3Fstate%3Dopen"),
      ))!;
      const raw = login.headers.getSetCookie()[0].split(";")[0],
        flow = sealer(key.toString("hex"), "flow").open(
          raw.slice(raw.indexOf("=") + 1),
        ) as { s: string; n: string; v: string };
      const { privateKey, publicKey } = generateKeyPairSync("rsa", {
        modulusLength: 2048,
      });
      const encode = (v: unknown) =>
        Buffer.from(JSON.stringify(v)).toString("base64url");
      const payload =
        encode({ alg: "RS256", kid: "test" }) +
        "." +
        encode({
          sub: "user",
          iss: "https://gitlab.example",
          aud: ["status-page"],
          exp: Math.floor(Date.now() / 1000) + 600,
          nonce: flow.n,
          iat: Math.floor(Date.now() / 1000),
          ...profile,
        });
      const jwt =
        payload +
        "." +
        rsaSign("RSA-SHA256", Buffer.from(payload), privateKey).toString(
          "base64url",
        );
      const replyToExchange = vi.fn(
        (_body: z.infer<typeof tokenRequestSchema>) =>
          HttpResponse.json({ access_token: "access", id_token: jwt }),
      );
      const jwksQuerySchema = z.object({ case: z.literal(label) });
      server.use(
        tokenExchange(tokenEndpoint, replyToExchange),
        http.get("https://identity.example/keys", ({ request }) => {
          const query = Object.fromEntries(new URL(request.url).searchParams);
          if (!jwksQuerySchema.safeParse(query).success)
            return HttpResponse.json(
              { error: "invalid_request" },
              { status: 400 },
            );
          return HttpResponse.json({
            keys: [{ ...publicKey.export({ format: "jwk" }), kid: "test" }],
          });
        }),
      );
      const r = (await oidc(
        pool,
        request(`/auth/callback?code=code&state=${flow.s}`, "GET", {
          cookie: raw,
        }),
      ))!;
      expect(pool.query).toHaveBeenCalledWith(expect.any(String), [
        "user",
        "email" in profile ? profile.email : null,
        expectedName,
      ]);
      expect(count.mock.calls).toContainEqual(["login.start"]);
      expect(count.mock.calls).toContainEqual(["login.callback.success"]);
      expect(count.mock.calls.filter(([name]) => name === "session.issued"))
        .toHaveLength(databaseFailure ? 0 : 1);
      if (databaseFailure) {
        expect(r.status).toBe(500);
        expect(await r.text()).toBe("login failed");
        expect(r.headers.getSetCookie()).toEqual([
          `${FLOW_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
        ]);
        return;
      }
      expect(r.status).toBe(302);
      expect(r.headers.get("location")).toBe("/admin/incidents?state=open");
      expect(r.headers.getSetCookie()).toHaveLength(2);
      const claims = verify(
        r.headers.getSetCookie()[0].split(";")[0].split("=")[1],
        key,
      )!;
      expect(claims.sub).toBe("user");
      expect(claims.epoch).toBe(2);
      expect(claims.exp - Math.floor(Date.now() / 1000)).toBeGreaterThan(43195);
      expect(networkRequest.mock.calls[0]?.[0]).toBe(tokenEndpoint);
      expect(networkRequest.mock.calls[1]?.[0]).toBe(jwksUri);
      const exchange = replyToExchange.mock.calls[0]?.[0];
      expect(exchange?.code_verifier).toBe(flow.v);
      expect(exchange?.client_secret).toBe("test-client-secret");
    },
  );
  it("rejects a forged id_token without creating an identity", async () => {
    const pool = db();
    const login = (await oidc(pool, request("/auth/login")))!;
    const cookie = login.headers.getSetCookie()[0].split(";")[0];
    const state = new URL(login.headers.get("location")!).searchParams.get(
      "state",
    );
    server.use(
      tokenExchange(defaultTokenEndpoint, () =>
        HttpResponse.json({ access_token: "access", id_token: "x.y.z" }),
      ),
    );
    const r = (await oidc(
      pool,
      request(`/auth/callback?code=code&state=${state}`, "GET", {
        cookie,
      }),
    ))!;
    expect(r.status).toBe(400);
    expect(pool.query).not.toHaveBeenCalled();
  });
});
describe("api/tests/admin_rest.rs credential matrix", () => {
  it("rejects no and wrong tokens, allows env bearer without a DB lookup", async () => {
    const pool = db();
    await expect(
      require_admin(pool, request("/api/v1/pages")),
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      require_admin(
        pool,
        request("/api/v1/pages", "GET", { authorization: "Bearer wrong" }),
      ),
    ).rejects.toMatchObject({ status: 401 });
    expect(
      await require_admin(
        pool,
        request("/api/v1/pages", "GET", {
          authorization: "Bearer test-admin-token",
        }),
      ),
    ).toBe("token:service");
    expect(pool.query).not.toHaveBeenCalled();
  });
  it.each([
    [true, 0, 200],
    [false, 0, 403],
    [true, 1, 401],
  ])(
    "re-reads role and epoch: admin=%s epoch=%s",
    async (is_admin, session_epoch, status) => {
      const pool = db();
      vi.mocked(pool.query).mockResolvedValue({
        rows: [{ user_id: "user", is_admin, session_epoch }],
      } as never);
      const req = request("/api/v1/pages", "GET", {
        cookie: set_cookie(
          sign(
            { sub: "user", epoch: 0, exp: Math.floor(Date.now() / 1000) + 600 },
            key,
          ),
        ),
      });
      if (status === 200) expect(await require_admin(pool, req)).toBe("user");
      else
        await expect(require_admin(pool, req)).rejects.toMatchObject({
          status,
        });
    },
  );
  it("bearer_admits_despite_stale_cookie_or_session_database_error", async () => {
    const pool = db(),
      cookie = set_cookie(
        sign(
          { sub: "user", epoch: 0, exp: Math.floor(Date.now() / 1000) + 600 },
          key,
        ),
      );
    expect(
      await require_admin(
        pool,
        request("/api/v1/pages", "GET", {
          cookie,
          authorization: "Bearer test-admin-token",
        }),
      ),
    ).toBe("token:service");
  });
  it("authenticates the pre-migration HMAC session format and refuses duplicate cookies", async () => {
    const pool = db();
    vi.mocked(pool.query).mockResolvedValue({
      rows: [{ user_id: "legacy", is_admin: true, session_epoch: 3 }],
    } as never);
    // Independent copy of the old wire construction, without the session signer.
    const payload = Buffer.from(
      JSON.stringify({
        sub: "legacy",
        epoch: 3,
        exp: Math.floor(Date.now() / 1000) + 12 * 3600,
      }),
    ).toString("base64url");
    const value =
      payload +
      "." +
      createHmac("sha256", key).update(payload).digest("base64url");
    const cookie = `__Host-sp_session=${value}`;
    expect(
      await require_admin(pool, request("/api/v1/pages", "GET", { cookie })),
    ).toBe("legacy");
    vi.mocked(pool.query).mockClear();
    for (const duplicate of [
      cookie,
      "__Host-sp_session=forged",
      "__Host-sp_session=",
    ]) {
      for (const header of [
        `${cookie}; ${duplicate}`,
        `${duplicate}; ${cookie}`,
      ])
        await expect(
          require_admin(
            pool,
            request("/api/v1/pages", "GET", { cookie: header }),
          ),
        ).rejects.toMatchObject({ status: 401 });
    }
    expect(pool.query).not.toHaveBeenCalled();
  });
  it("malformed and forged signatures are rejected before DB lookup", async () => {
    const pool = db();
    await expect(
      require_admin(
        pool,
        request("/api/v1/pages", "GET", {
          cookie: "__Host-sp_session=forged.value",
        }),
      ),
    ).rejects.toMatchObject({ status: 401 });
    expect(pool.query).not.toHaveBeenCalled();
  });
});
