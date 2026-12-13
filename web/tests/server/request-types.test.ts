import { it, expect, vi, afterEach } from "vitest";
import type { Queryable } from "../../src/lib/server/db";
import { admin } from "../../src/lib/server/admin";
import { body } from "../../src/lib/server/http";
afterEach(() => vi.unstubAllEnvs());
it("legacy Serde type errors are 422 before any database mutation, including optional fields", async () => {
  vi.stubEnv("STATUS_PAGE_ADMIN_TOKEN", "test-admin-token");
  const pool = {
      query: vi.fn().mockRejectedValue(new Error("unexpected DB call")),
    } as unknown as Queryable,
    id = "11111111-1111-4111-8111-111111111111";
  for (const [path, payload] of [
    [`/pages/${id}/components`, { name: "API", description: 42 }],
    [
      `/components/${id}/sources`,
      { kind: "http", config: {}, interval_seconds: 1.5 },
    ],
    [`/components/${id}/status`, { status: false }],
    [
      `/pages/${id}/incidents`,
      { title: "Incident", body: "Body", component_ids: ["bad-uuid"] },
    ],
  ]) {
    await expect(
      admin(
        pool,
        new Request("https://status.example/api/v1" + path, {
          method: "POST",
          headers: {
            authorization: "Bearer test-admin-token",
            "content-type": "application/json",
          },
          body: JSON.stringify(payload),
        }),
      ),
    ).rejects.toMatchObject({ status: 422 });
  }
  expect(pool.query).not.toHaveBeenCalled();
});
it("invalid UTF-8 and truncated request streams never become accepted JSON", async () => {
  const bytes = new Uint8Array([123, 34, 97, 34, 58, 34, 0xff, 34, 125]);
  await expect(
    body(
      new Request("http://localhost", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: bytes,
      }),
    ),
  ).rejects.toMatchObject({ status: 400 });
  const stream = new ReadableStream({
    start(c) {
      c.error(new Error("truncated"));
    },
  });
  await expect(
    body(
      new Request("http://localhost", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: stream,
        duplex: "half",
      } as RequestInit),
    ),
  ).rejects.toMatchObject({ status: 400 });
});
