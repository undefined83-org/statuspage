import { afterEach, describe, expect, it, vi } from "vitest";
import { RateLimits } from "../../src/lib/server/security";
import { enabled, harness, scalar } from "./support";

// status-page#69: admin and subscribe limits live in Postgres, so every pod
// counts against one budget and no flood of other addresses evicts a count.
describe.skipIf(!enabled)("rate limits — PostgreSQL 16", () => {
  const h = harness();
  afterEach(() => vi.useRealTimers());

  it("shares the admin budget between two pods", async () => {
    const a = new RateLimits(h.db), b = new RateLimits(h.db);
    for (let i = 0; i < 30; i++) {
      expect(await a.check("/api/v1/pages", "203.0.113.20", null)).toBe(0);
      expect(await b.check("/api/nextao/v1/incidents", "203.0.113.20", null)).toBe(0);
    }
    expect(await a.check("/api/v1/pages", "203.0.113.20", null)).toBeGreaterThan(0);
    expect(await b.check("/api/v1/pages", "203.0.113.20", null)).toBeGreaterThan(0);
    expect(await scalar(h.db(), "SELECT points FROM rate_limits WHERE key = 'admin:203.0.113.20'")).toBe(62);
  });

  it("still refuses a limited subscriber after 20,000 other addresses, then lets it in after the window (rule 8)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // A fresh RateLimits per call stands for many pods: the global per-pod
    // shield never fills, so only the Postgres limit decides.
    const pod = () => new RateLimits(h.db);
    for (let i = 0; i < 5; i++) expect(await pod().check("/api/v1/subscribe", "203.0.113.30", null)).toBe(0);
    expect(await pod().check("/api/v1/subscribe", "203.0.113.30", null)).toBe(60);
    const flood = pod();
    for (let start = 0; start < 20_000; start += 50)
      await Promise.all(
        Array.from({ length: 50 }, (_, j) => {
          const i = start + j;
          return flood.check("/api/v1/subscribe", `10.${i >> 16}.${(i >> 8) & 255}.${i & 255}`, null);
        }),
      );
    expect(await scalar(h.db(), "SELECT count(*)::int FROM rate_limits WHERE key LIKE 'subscriber:10.%'")).toBe(20_000);
    expect(await pod().check("/api/v1/subscribe/confirm/t", "203.0.113.30", null)).toBeGreaterThan(0);
    vi.advanceTimersByTime(60_000);
    expect(await pod().check("/api/v1/subscribe", "203.0.113.30", null)).toBe(0);
  }, 60_000);

  it("keeps a refused address refused and answers within the deadline when Postgres stalls", async () => {
    const pod = new RateLimits(h.db, 200);
    for (let i = 0; i < 5; i++) expect(await pod.check("/api/v1/subscribe", "203.0.113.40", null)).toBe(0);
    expect(await pod.check("/api/v1/subscribe", "203.0.113.40", null)).toBeGreaterThan(0);
    // Another session holds the table: every limiter query now waits.
    const holder = await h.db().connect();
    try {
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE rate_limits IN ACCESS EXCLUSIVE MODE");
      const started = Date.now();
      // Refused by this pod's memory, without asking Postgres.
      expect(await pod.check("/api/v1/subscribe", "203.0.113.40", null)).toBeGreaterThan(0);
      expect(Date.now() - started).toBeLessThan(100);
      // A new address is decided by the per-pod fallback once the deadline passes.
      const fresh = Date.now();
      expect(await pod.check("/api/v1/subscribe", "203.0.113.41", null)).toBe(0);
      expect(Date.now() - fresh).toBeLessThan(600);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
  });

  it("migration 0033 reverts and reapplies", async () => {
    const { revert_migrations, run_migrations } = await import("@status-page/core/migrate");
    await revert_migrations(h.db(), 32);
    expect(await scalar(h.db(), "SELECT to_regclass('rate_limits') IS NULL")).toBe(true);
    await run_migrations(h.db());
    expect(await scalar(h.db(), "SELECT to_regclass('rate_limits') IS NOT NULL")).toBe(true);
  });
});
