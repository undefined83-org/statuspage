import { it, expect } from "vitest";
import { decode_cursor, type Cursor } from "../../src/lib/server/incident-api";
import { sign_value } from "../../src/lib/server/session";
const key = Buffer.alloc(32, 4),
  page = "11111111-1111-4111-8111-111111111111",
  other = "22222222-2222-4222-8222-222222222222";
const cursor: Cursor = {
  v: 1,
  page,
  feed: "incidents",
  upper: ["2026-10-01T01:00:00.123456Z", page],
  last: ["2026-10-01T00:00:00.123456Z", other],
  exp: 1000,
};
it("cursors bind page, feed, upper boundary, last tuple and expiry with an authenticated signature", () => {
  const token = sign_value(cursor, key);
  expect(decode_cursor(token, page, "incidents", key, 999)).toEqual(cursor);
  for (const [value, p, feed, k, now] of [
    [token, other, "incidents", key, 999],
    [token, page, "maintenances", key, 999],
    [token, page, "incidents", Buffer.alloc(32, 5), 999],
    [token, page, "incidents", key, 1000],
    [token + "x", page, "incidents", key, 999],
    ["x".repeat(1001), page, "incidents", key, 999],
  ] as const)
    expect(() => decode_cursor(value, p, feed, k, now)).toThrowError(
      expect.objectContaining({ status: 400, code: "invalid_cursor" }),
    );
});
