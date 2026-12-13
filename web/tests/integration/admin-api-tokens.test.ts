import { describe, expect, it } from "vitest";
import { parse_token, revoke, RevokeOutcome } from "@status-page/core/api_token";
import { admin } from "../../src/lib/server/admin";
import { ApiToken, ApiTokenCreated } from "../../src/lib/contract/schemas";
import { enabled, harness } from "./support";

const future = () => new Date(Date.now() + 86_400_000).toISOString();

describe.skipIf(!enabled)("API key management — PostgreSQL 16", () => {
  const h = harness();

  it("needs the admin gate", async () => {
    expect((await h.call("/api/v1/tokens", "GET", undefined, {})).status).toBe(401);
    expect((await h.call("/api/v1/tokens", "POST", { name: "x", scope: "read" }, {})).status).toBe(401);
    expect((await h.call("/api/v1/tokens/0123456789abcdef", "DELETE", undefined, {})).status).toBe(401);
    const page = await h.page();
    // Only an all-pages admin key passes; page-bound and lesser scopes do not.
    const others = [
      await h.token(page.id),
      await h.token(page.id, "read"),
      await h.token(null, "read"),
    ];
    const pageAdmin = await h.token(null, "admin");
    await h.db().query("UPDATE api_tokens SET page_id=$2 WHERE id=$1", [pageAdmin.row.id, page.id]);
    for (const t of [...others, pageAdmin]) {
      const as = { authorization: `Bearer ${t.token}` };
      expect((await h.call("/api/v1/tokens", "GET", undefined, as)).status).toBe(401);
      expect((await h.call("/api/v1/tokens", "POST", { name: "x", scope: "admin" }, as)).status).toBe(401);
    }
    const wrong = await h.call("/api/v1/tokens", "PATCH");
    expect(wrong.status).toBe(405);
    expect(wrong.headers.get("allow")).toBe("GET,HEAD,POST");
    expect((await h.call("/api/v1/tokens/0123456789abcdef", "PATCH")).headers.get("allow")).toBe("GET,HEAD,DELETE");
    expect((await h.call("/api/v1/tokens", "HEAD")).status).toBe(200);
  });

  it("creates a key that works once, lists it without the secret, and revokes it", async () => {
    const created = await h.call("/api/v1/tokens", "POST", { name: "  observability  ", scope: "admin", expires_at: future() });
    expect(created.status).toBe(201);
    expect(created.headers.get("cache-control")).toBe("private, no-store");
    const key = await created.json();
    expect(key).toMatchObject({ name: "observability", scope: "admin", page_id: null, created_by: "token:service", revoked_at: null });
    expect(key.token).toMatch(new RegExp(`^spat_p_${key.ident}_`));
    expect(ApiTokenCreated.safeParse({ ...key, secret_hash: "x" }).success).toBe(false);
    const secret = parse_token(key.token)![1];

    // The minted key passes the admin gate and is attributed to itself.
    const asKey = { authorization: `Bearer ${key.token}` };
    expect((await h.call("/api/v1/pages", "GET", undefined, asKey)).status).toBe(200);

    const listed = await (await h.call("/api/v1/tokens")).json();
    const mine = listed.find((t: { ident: string }) => t.ident === key.ident);
    expect(mine.last_used_at).not.toBeNull();
    const one = await (await h.call(`/api/v1/tokens/${key.ident}`)).json();
    expect(one.ident).toBe(key.ident);
    for (const body of [JSON.stringify(listed), JSON.stringify(one)]) {
      expect(body).not.toContain(secret);
      expect(body).not.toContain(key.token);
      expect(body).not.toMatch(/secret|hash|"token"/);
    }
    for (const t of [...listed, one]) expect(ApiToken.safeParse(t).success).toBe(true);

    expect((await h.call(`/api/v1/tokens/${key.ident}`, "DELETE")).status).toBe(204);
    expect((await h.call(`/api/v1/tokens/${key.ident}`, "DELETE")).status).toBe(204);
    expect((await h.call("/api/v1/pages", "GET", undefined, asKey)).status).toBe(401);
    const revoked = await (await h.call(`/api/v1/tokens/${key.ident}`)).json();
    expect(revoked).toMatchObject({ revoked_by: "token:service", revoked_at: expect.any(String) });

    const active = await (await h.call("/api/v1/tokens")).json();
    expect(active.some((t: { ident: string }) => t.ident === key.ident)).toBe(false);
    const all = await (await h.call("/api/v1/tokens?all=true")).json();
    expect(all.some((t: { ident: string }) => t.ident === key.ident)).toBe(true);
  });

  it("scopes incident:write keys to one existing page with an optional reporter", async () => {
    const page = await h.page();
    const created = await h.call("/api/v1/tokens", "POST", {
      name: "reporter", scope: "incident:write", page_id: page.id.toUpperCase(),
      reporter: { agent_id: "agent-1", name: "Agent One" },
    });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({
      page_id: page.id, reporter: { agent_id: "agent-1", name: "Agent One" }, expires_at: null,
    });
    const missing = "00000000-0000-4000-8000-000000000000";
    expect((await h.call("/api/v1/tokens", "POST", { name: "x", scope: "read", page_id: missing })).status).toBe(404);
  });

  it("refuses invalid requests without minting", async () => {
    const page = await h.page();
    const before = (await h.db().query("SELECT count(*)::int AS n FROM api_tokens")).rows[0].n;
    const bad: [unknown, number][] = [
      [{ scope: "read" }, 422],
      [{ name: "  ", scope: "read" }, 400],
      [{ name: "a\0b", scope: "read" }, 400],
      [{ name: "x".repeat(201), scope: "read" }, 400],
      [{ name: "x", scope: "owner" }, 400],
      [{ name: "x", scope: "admin", page_id: page.id }, 400],
      [{ name: "x", scope: "incident:write" }, 400],
      [{ name: "x", scope: "read", page_id: "nope" }, 400],
      [{ name: "x", scope: "read", reporter: { agent_id: "a", name: "b" } }, 400],
      [{ name: "x", scope: "incident:write", page_id: page.id, reporter: "a" }, 422],
      [{ name: "x", scope: "read", expires_at: "2000-01-01T00:00:00Z" }, 400],
      [{ name: "x", scope: "read", expires_at: "tomorrow" }, 400],
      [{ name: "x", scope: "read", expires_at: "2099-02-30T00:00:00Z" }, 400],
      [{ name: "x", scope: "read", expires_at: "2099-02-30" }, 400],
      [{ name: "x", scope: "read", expires_at: "2099-01-01T00:00:00" }, 400],
      [{ name: "x", scope: "read", expires_at: 4102444800 }, 422],
      [{ name: "x", scope: "read", expires_at: "9999-12-31T23:59:59-01:00" }, 400],
      [{ name: "x", scope: "read", expires_at: "2099-02-10T12:34:60Z" }, 400],
      [{ name: "x", scope: "read", reporter: 42 }, 422],
      [{ name: "x" }, 422],
      [{ name: "x", scope: 42 }, 422],
      [{ name: "x", scope: "read", page_id: 7 }, 422],
    ];
    for (const [payload, status] of bad) {
      const r = await h.call("/api/v1/tokens", "POST", payload);
      expect({ payload, status: r.status }).toEqual({ payload, status });
    }
    expect((await h.db().query("SELECT count(*)::int AS n FROM api_tokens")).rows[0].n).toBe(before);
  });

  it("accepts the CLI's date-only expiry as UTC midnight", async () => {
    const r = await h.call("/api/v1/tokens", "POST", { name: "dated", scope: "read", expires_at: "2099-12-31" });
    expect(r.status).toBe(201);
    expect((await r.json()).expires_at).toBe("2099-12-31T00:00:00.000Z");
    const edge = await h.call("/api/v1/tokens", "POST", { name: "edge", scope: "read", expires_at: "9999-12-31T23:59:59Z" });
    expect(edge.status).toBe(201);
  });

  it("keeps the first revoker when revokes race", async () => {
    const key = await h.token(null, "admin");
    const outcomes = await Promise.all(["a", "b", "c", "d"].map((who) => revoke(h.db(), key.row.ident, who)));
    expect(outcomes.filter((o) => o === RevokeOutcome.Revoked)).toHaveLength(1);
    expect(outcomes.filter((o) => o === RevokeOutcome.AlreadyRevoked)).toHaveLength(3);
    const first = (await h.db().query("SELECT revoked_by, revoked_at FROM api_tokens WHERE id=$1", [key.row.id])).rows[0];
    expect((await h.call(`/api/v1/tokens/${key.row.ident}`, "DELETE")).status).toBe(204);
    const after = (await h.db().query("SELECT revoked_by, revoked_at FROM api_tokens WHERE id=$1", [key.row.id])).rows[0];
    expect(after).toEqual(first);
  });

  it("answers 404 for an unknown or malformed ident and 400 for a bad list flag", async () => {
    expect((await h.call("/api/v1/tokens/0123456789abcdef")).status).toBe(404);
    expect((await h.call("/api/v1/tokens/0123456789abcdef", "DELETE")).status).toBe(404);
    expect((await h.call("/api/v1/tokens/not-a-key", "DELETE")).status).toBe(404);
    expect((await h.call("/api/v1/tokens?all=yes")).status).toBe(400);
  });

  it("leaves unrelated paths to the other handlers", async () => {
    const request = new Request("https://status.example/api/v1/tokensx");
    expect(await admin(h.db(), request)).toBeNull();
  });
});
