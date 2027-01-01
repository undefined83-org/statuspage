import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { counters } from "../../src/lib/server/auth-counters";
import { resolve_session, require_principal } from "../../src/lib/server/auth";
// The actor a global admin resolves to; non-admin access is in page-roles tests.
const require_admin = async (...a: Parameters<typeof require_principal>) => (await require_principal(...a)).actor;
import { oidc } from "../../src/lib/server/oidc";
import { sign, COOKIE_NAME } from "../../src/lib/server/session";
import type { Queryable } from "../../src/lib/server/db";

const key = Buffer.alloc(32, 3);
const claims = () => ({ sub: "private-user", epoch: 2, exp: Math.floor(Date.now() / 1000) + 600 });
const cookie = (value: unknown = claims()) => `${COOKIE_NAME}=${sign(value, key)}`;
const request = (value?: string) => new Request("https://status.example/admin", {
  headers: value === undefined ? {} : { cookie: value },
});
const pool = (rows: unknown[] = [{ user_id: "private-user", session_epoch: 2, is_admin: true }]) => ({
  query: vi.fn().mockResolvedValue({ rows }),
}) as unknown as Queryable;
beforeEach(() => {
  vi.stubEnv("STATUS_PAGE_SESSION_KEY", key.toString("hex"));
  vi.stubEnv("STATUS_PAGE_OIDC_ISSUER", "https://gitlab.example");
  vi.stubEnv("STATUS_PAGE_OIDC_CLIENT_ID", "test");
  vi.stubEnv("STATUS_PAGE_OIDC_CLIENT_SECRET", "private-secret");
  vi.stubEnv("STATUS_PAGE_OIDC_REDIRECT_URI", "https://status.example/auth/callback");
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("product session outcomes", () => {
  it.each([
    ["absent", undefined, undefined, "session.missing", 401],
    ["other cookie", "other=value", undefined, "session.missing", 401],
    ["name without a value", COOKIE_NAME, undefined, "session.missing", 401],
    ["empty", `${COOKIE_NAME}=`, undefined, "session.invalid", 401],
    ["empty after spaced name", `${COOKIE_NAME} =`, undefined, "session.invalid", 401],
    ["malformed", `${COOKIE_NAME}=broken`, undefined, "session.invalid", 401],
    ["duplicate", `${cookie()}; ${cookie()}`, undefined, "session.invalid", 401],
    ["wrong signature", `${COOKIE_NAME}=${sign(claims(), Buffer.alloc(32, 9))}`, undefined, "session.invalid", 401],
    ["malformed expired claims", cookie({ ...claims(), epoch: "2", exp: 1 }), undefined, "session.invalid", 401],
    ["expired", cookie({ ...claims(), exp: 1 }), undefined, "session.expired", 401],
    ["unknown", cookie(), [], "session.invalid", 401],
    ["revoked", cookie(), [{ user_id: "private-user", session_epoch: 3, is_admin: true }], "session.revoked", 401],
    ["valid admin", cookie(), undefined, "session.valid", 200],
    ["valid non-admin", cookie(), [{ user_id: "private-user", session_epoch: 2, is_admin: false }], "session.valid", 403],
  ] as const)("%s counts once", async (_, value, rows, outcome, status) => {
    const count = vi.spyOn(counters, "count"), req = request(value), db = pool(rows ? [...rows] : undefined);
    expect((await resolve_session(db, req)).status).toBe(status);
    expect((await resolve_session(db, req)).status).toBe(status);
    expect(count.mock.calls).toEqual([[outcome]]);
    await resolve_session(db, request(value));
    expect(count.mock.calls).toEqual([[outcome], [outcome]]);
  });
  it("a missing key counts invalid and retains 401", async () => {
    vi.stubEnv("STATUS_PAGE_SESSION_KEY", "short");
    const count = vi.spyOn(counters, "count");
    expect(await resolve_session(pool(), request(cookie()))).toEqual({ status: 401 });
    expect(count.mock.calls).toEqual([["session.invalid"]]);
  });
  it("counting failures preserve both successful and rejected session results", async () => {
    vi.spyOn(counters, "count").mockImplementation(() => { throw new Error("sink unavailable"); });
    expect(await resolve_session(pool(), request(cookie()))).toEqual({ status: 200, actor: "private-user", admin: true });
    expect(await resolve_session(pool(), request())).toEqual({ status: 401 });
  });
  it("DB errors do not invent a session outcome; bearer requests do not resolve a session", async () => {
    const count = vi.spyOn(counters, "count"), db = pool();
    vi.mocked(db.query).mockRejectedValueOnce(new Error("db unavailable"));
    await expect(resolve_session(db, request(cookie()))).rejects.toThrow("db unavailable");
    vi.stubEnv("STATUS_PAGE_ADMIN_TOKEN", "private-bearer");
    expect(await require_admin(db, new Request("https://status.example/api/v1/pages", {
      headers: { authorization: "Bearer private-bearer", cookie: cookie() },
    }))).toBe("token:service");
    expect(count).not.toHaveBeenCalled();
  });
});

describe("logout outcomes", () => {
  it.each([false, true])("successful cookie clearing counts once, cookie present=%s", async (present) => {
    const count = vi.spyOn(counters, "count"), db = pool();
    const response = (await oidc(db, new Request("https://status.example/auth/logout", {
      method: "POST", headers: { origin: "https://status.example", ...(present ? { cookie: cookie() } : {}) },
    })))!;
    expect(response.status).toBe(204);
    expect(count.mock.calls).toEqual([["session.revoke.success"]]);
  });
  it("does not count failed revocation or rejected CSRF", async () => {
    const count = vi.spyOn(counters, "count"), db = pool();
    vi.mocked(db.query).mockRejectedValue(new Error("db unavailable"));
    expect((await oidc(db, new Request("https://status.example/auth/logout", {
      method: "POST", headers: { origin: "https://status.example", cookie: cookie() },
    })))!.status).toBe(503);
    await expect(oidc(db, new Request("https://status.example/auth/logout", {
      method: "POST", headers: { origin: "https://evil.example", cookie: cookie() },
    }))).rejects.toMatchObject({ status: 403 });
    expect(count).not.toHaveBeenCalled();
  });
  it("throwing counters preserve logout success", async () => {
    vi.spyOn(counters, "count").mockImplementation(() => { throw new Error("sink unavailable"); });
    expect((await oidc(pool(), new Request("https://status.example/auth/logout", { method: "POST" })))!.status).toBe(204);
  });
});
