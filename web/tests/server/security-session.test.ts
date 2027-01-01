import { describe, it, expect, vi, afterEach } from "vitest";
import {
  RateLimits,
  TrustedProxyIpExtractor,
  securityHeaders,
} from "../../src/lib/server/security";
import {
  sign,
  verify,
  set_cookie,
  clear_cookie,
  from_cookie_header,
  sessionKey,
} from "../../src/lib/server/session";
import { sanitize_return_to, pkce_challenge } from "../../src/lib/server/oidc";
import { exportSubscribers } from "../../src/lib/server/subscriber-csv";
import type { Queryable } from "../../src/lib/server/db";
describe("session.rs parity", () => {
  const key = Buffer.alloc(32, 7),
    claims = { sub: "u:1", epoch: 3, exp: 1000 };
  it("round trips and rejects expired, malformed, wrong key and payload tampering", () => {
    const value = sign(claims, key);
    expect(verify(value, key, 500)).toEqual(claims);
    expect(verify(value, key, 1000)).toBeNull();
    expect(verify(value, key, 1001)).toBeNull();
    expect(verify(value, Buffer.alloc(32, 9), 500)).toBeNull();
    const forged =
      Buffer.from(JSON.stringify({ ...claims, epoch: 99 })).toString(
        "base64url",
      ) +
      "." +
      value.split(".")[1];
    expect(verify(forged, key, 500)).toBeNull();
    for (const s of ["no-dot", "a.b.c", "a.b"])
      expect(verify(s, key, 0)).toBeNull();
  });
  it("rejects a short signing key and preserves cookie attributes", () => {
    const before = process.env.STATUS_PAGE_SESSION_KEY;
    process.env.STATUS_PAGE_SESSION_KEY = "abcd";
    expect(sessionKey()).toBeNull();
    if (before === undefined) delete process.env.STATUS_PAGE_SESSION_KEY;
    else process.env.STATUS_PAGE_SESSION_KEY = before;
    expect(set_cookie("v", 3600)).toBe(
      "__Host-sp_session=v; Max-Age=3600; Path=/; HttpOnly; Secure; SameSite=Lax",
    );
    expect(clear_cookie()).toContain("Max-Age=0");
    expect(from_cookie_header("a=1; __Host-sp_session=xyz; b=2")).toBe("xyz");
    expect(from_cookie_header("other=1")).toBeNull();
  });
});
describe("set_cookie", () => {
  it("encodes a value that would end the cookie early", () => {
    expect(set_cookie("a;b\r\nc", 60)).toMatch(/^__Host-sp_session=a%3Bb%0D%0Ac; /);
  });
  it("leaves a signed value unchanged", () => {
    const value = sign({ sub: "u", epoch: 1, exp: 1000 }, Buffer.alloc(32, 7));
    expect(set_cookie(value).split("; ")[0]).toBe(`__Host-sp_session=${value}`);
  });
  it.each([
    ["age", () => set_cookie("v", NaN)],
    ["name", () => set_cookie("v", 60, "bad name;")],
  ])("refuses an invalid %s", (_, make) => expect(make).toThrow(TypeError));
});
describe("trusted_proxy.rs and security.rs parity", () => {
  it("never trusts spoofed XFF from a direct or private-network peer", () => {
    const ext = new TrustedProxyIpExtractor("");
    for (const peer of ["203.0.113.9", "10.1.2.3", "172.16.5.6", "192.168.1.1"])
      for (const xff of ["1.1.1.1", "2.2.2.2", null])
        expect(ext.extract(peer, xff)).toBe(peer);
  });
  it("uses the rightmost untrusted valid hop, with loopback-only fallback", () => {
    for (const cfg of ["", "garbage", "10.0.0.0/999"]) {
      const ext = new TrustedProxyIpExtractor(cfg);
      expect(ext.extract("127.0.0.1", "198.51.100.7, 127.0.0.1")).toBe(
        "198.51.100.7",
      );
      expect(ext.extract("::1", "garbage")).toBe("::1");
    }
    const ext = new TrustedProxyIpExtractor("172.20.0.0/16,2001:db8::/32");
    expect(ext.extract("172.20.0.5", "198.51.100.7")).toBe("198.51.100.7");
    expect(ext.extract("172.20.0.5", "198.51.100.7, ::ffff:172.20.0.9")).toBe("198.51.100.7");
    expect(ext.extract("172.20.0.5", "::ffff:198.51.100.8")).toBe("198.51.100.8");
    expect(ext.trusted("::ffff:172.20.0.5")).toBe(true);
    expect(ext.extract("10.0.0.9", "198.51.100.7")).toBe("10.0.0.9");
    expect(ext.trusted("2001:db8::5")).toBe(true);
  });
  afterEach(() => vi.useRealTimers());
  /** Postgres that never answers: admin and subscribe fall back to memory. */
  const down = () =>
    ({ connect: () => Promise.reject(new Error("down")) }) as never;
  it("allows 60 requests per address per 30 s, and counts forged XFF as the peer", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const limits = new RateLimits(down);
    for (let i = 0; i < 60; i++)
      expect(await limits.check("/", "203.0.113.9", `198.51.100.${i}`)).toBe(0);
    expect(await limits.check("/", "203.0.113.9", null)).toBe(30);
    expect(await limits.check("/", "203.0.113.10", null)).toBe(0);
    vi.advanceTimersByTime(30_000);
    expect(await limits.check("/", "203.0.113.9", null)).toBe(0);
  });
  it("never counts the page's own scripts, so visitors who share an address all see the page", async () => {
    const limits = new RateLimits(down);
    for (let i = 0; i < 500; i++)
      expect(await limits.check("/_pub/immutable/entry/start.js", "203.0.113.9", null)).toBe(0);
    for (let i = 0; i < 60; i++) expect(await limits.check("/", "203.0.113.9", null)).toBe(0);
    expect(await limits.check("/", "203.0.113.9", null)).toBeGreaterThan(0);
  });
  it("counts the admin API apart from the page, 60 per 10 s", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const limits = new RateLimits(down);
    for (let i = 0; i < 60; i++) {
      expect(await limits.check("/", "203.0.113.9", null)).toBe(0);
      expect(await limits.check("/api/v1/pages", "203.0.113.9", null)).toBe(0);
    }
    expect(await limits.check("/api/v1/pages", "203.0.113.9", null)).toBe(10);
  });
  it("still refuses a limited address after 20,000 other addresses (rule 8)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const limits = new RateLimits(down);
    for (let i = 0; i < 60; i++) await limits.check("/", "203.0.113.9", null);
    for (let i = 0; i < 20_000; i++)
      expect(await limits.check("/", `10.${i >> 16}.${(i >> 8) & 255}.${i & 255}`, null)).toBe(0);
    expect(await limits.check("/", "203.0.113.9", null)).toBeGreaterThan(0);
    vi.advanceTimersByTime(30_000);
    expect(await limits.check("/", "203.0.113.9", null)).toBe(0);
  });
  it("destroys a connection whose reply is lost, and returns one that arrives late unused", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const released: unknown[] = [];
    const client = { query: () => new Promise(() => {}), release: (destroy?: boolean) => released.push(destroy) };
    const lost = new RateLimits(() => ({ connect: async () => client }) as never, 50);
    const pendingQuery = lost.check("/api/v1/pages", "203.0.113.50", null);
    await vi.advanceTimersByTimeAsync(50);
    expect(await pendingQuery).toBe(0);
    expect(released).toEqual([true]);
    released.length = 0;
    const slow = new RateLimits(
      () => ({ connect: () => new Promise((r) => setTimeout(() => r(client), 100)) }) as never,
      50,
    );
    const pendingConnection = slow.check("/api/v1/pages", "203.0.113.51", null);
    await vi.advanceTimersByTimeAsync(50);
    expect(await pendingConnection).toBe(0);
    expect(released).toEqual([]);
    await vi.advanceTimersByTimeAsync(50);
    expect(released).toEqual([undefined]);
  });
  it("keeps admin and subscribe limits in memory when Postgres is down", async () => {
    const limits = new RateLimits(down);
    for (let i = 0; i < 60; i++) expect(await limits.check("/api/v1/pages", "203.0.113.9", null)).toBe(0);
    expect(await limits.check("/api/nextao/v1/incidents", "203.0.113.9", null)).toBe(10);
    for (let i = 0; i < 5; i++) expect(await limits.check("/api/v1/subscribe", "203.0.113.8", null)).toBe(0);
    expect(await limits.check("/api/v1/subscribe/confirm/x", "203.0.113.8", null)).toBe(60);
    expect(await limits.check("/api/v1/subscribe/unsubscribe/x", "203.0.113.8", null)).toBe(0);
    expect(await limits.check("/status", "203.0.113.8", null)).toBe(0);
  });
  it("sets all six headers on success, errors and SSE, preserving nonce CSP", () => {
    for (const status of [200, 401, 404, 429, 500]) {
      const r = securityHeaders(new Response(null, { status }));
      expect(r.headers.get("strict-transport-security")).toBe(
        "max-age=31536000; includeSubDomains",
      );
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      expect(r.headers.get("x-frame-options")).toBe("DENY");
      expect(r.headers.get("referrer-policy")).toBe(
        "strict-origin-when-cross-origin",
      );
      expect(r.headers.get("permissions-policy")).toBe(
        "geolocation=(), microphone=(), camera=()",
      );
      expect(r.headers.get("content-security-policy")).toContain(
        "frame-ancestors 'none'",
      );
      expect(r.headers.get("content-security-policy")).not.toContain(
        "script-src 'self' 'unsafe-inline'",
      );
    }
    expect(
      securityHeaders(
        new Response(null, {
          headers: { "content-security-policy": "script-src 'nonce-x'" },
        }),
      ).headers.get("content-security-policy"),
    ).toBe("script-src 'nonce-x'");
    expect(
      securityHeaders(
        new Response(null, {
          headers: { "referrer-policy": "same-origin" },
        }),
      ).headers.get("referrer-policy"),
    ).toBe("same-origin");
  });
});
it("oidc.rs redirect sanitizer and RFC7636 S256 vector", () => {
  for (const value of [
    null,
    "https://evil.test",
    "//evil.test",
    "/%0d%0aheader",
    "/auth/login",
    "/auth/callback",
    "/auth/logout",
    "/admin#fragment",
    "/\\evil.test",
    "/admin\n",
  ])
    expect(sanitize_return_to(value)).toBe("/admin");
  expect(sanitize_return_to("/admin/incidents?state=open")).toBe(
    "/admin/incidents?state=open",
  );
  expect(pkce_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
    "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
  );
});

it("sanitizes page slugs in subscriber CSV Content-Disposition headers", async () => {
  const db = {
    query: vi
      .fn()
      .mockResolvedValueOnce({
        rows: [{ slug: 'acme"; filename="evil.csv\r\nX-Injected: 1' }],
      })
      .mockResolvedValueOnce({ rows: [] }),
  } as unknown as Queryable;
  const res = await exportSubscribers(
    db,
    "11111111-1111-4111-8111-111111111111",
    new URL("https://status.example/api/v1/pages/11111111-1111-4111-8111-111111111111/subscribers/export"),
    "s.id,s.email,s.state,s.created_at,'{}'::text[] AS scope",
  );
  expect(res.headers.get("content-disposition")).toBe(
    'attachment; filename="subscribers-acme_filename_evil.csv_X-Injected_1.csv"',
  );
});
