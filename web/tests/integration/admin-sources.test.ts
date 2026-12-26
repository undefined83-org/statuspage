import { describe, expect, it } from "vitest";
import { SourceList, SourceSummary } from "../../src/lib/contract/schemas";
import { enabled, harness, scalar } from "./support";

describe.skipIf(!enabled)("status checks in the admin API — PostgreSQL 16", () => {
  const h = harness();

  async function setup() {
    const page = await (await h.call("/api/v1/pages", "POST", { slug: "checks", name: "Checks" })).json();
    const component = await (await h.call(`/api/v1/pages/${page.id}/components`, "POST", { name: "API" })).json();
    const config = { url: "https://api.example.com", expect_status: 204 };
    const source = await (await h.call(`/api/v1/components/${component.id}/sources`, "POST", { kind: "http", config })).json();
    return { page: page.id as string, component: component.id as string, source: source.id as string, config };
  }
  const list = async (page: string) => SourceList.parse(await (await h.call(`/api/v1/pages/${page}/sources`)).json());
  const status = (component: string) => scalar(h.db(), "SELECT status FROM components WHERE id=$1", [component]);

  it("lists a page's checks with their latest result", async () => {
    const { page, component, source, config } = await setup();
    const check = { id: source, component_id: component, kind: "http", config, interval_seconds: 60, timeout_ms: 5000, enabled: true };
    expect(await list(page)).toEqual([{ ...check, last_check: null }]);
    for (const [state, time] of [["operational", "2026-12-01T10:00:00Z"], ["major_outage", "2026-12-01T10:01:00Z"]])
      await h.db().query(
        "INSERT INTO component_checks_history(source_id,component_id,page_id,status,observed_at,detail) VALUES($1,$2,$3,$4,$5,$6)",
        [source, component, page, state, time, { http_status: 500 }],
      );
    expect(await list(page)).toEqual([{
      ...check,
      last_check: { status: "major_outage", latency_ms: null, observed_at: "2026-12-01T10:01:00Z", detail: { http_status: 500 } },
    }]);
    expect((await h.call("/api/v1/pages/11111111-1111-4111-8111-111111111111/sources")).status).toBe(404);
  });

  it("changes a check, runs it at once and keeps what was not sent", async () => {
    const { page, source, config } = await setup();
    await h.db().query("UPDATE status_sources SET next_due_at=now()+interval '1 hour' WHERE id=$1", [source]);
    const r = await h.call(`/api/v1/sources/${source}`, "PATCH", { interval_seconds: 300 });
    expect(r.status).toBe(200);
    expect(SourceSummary.parse(await r.json())).toMatchObject({ config, interval_seconds: 300, timeout_ms: 5000, enabled: true });
    expect(await scalar(h.db(), "SELECT next_due_at<=now() FROM status_sources WHERE id=$1", [source])).toBe(true);
    const url = "https://secret-host.example.com";
    expect((await h.call(`/api/v1/sources/${source}`, "PATCH", { config: { url } })).status).toBe(200);
    expect((await list(page))[0]).toMatchObject({ config: { url }, interval_seconds: 300 });
    // The activity log, which page owners read, does not name the address.
    const log = await (await h.call(`/api/v1/pages/${page}/activity`)).text();
    expect(log).toContain("config_changed");
    expect(log).not.toContain("secret-host");
    for (const [bad, code] of [[{ interval_seconds: 4 }, 400], [{ timeout_ms: 1 }, 400], [{ config: null }, 422], [{ enabled: "no" }, 422]] as const)
      expect((await h.call(`/api/v1/sources/${source}`, "PATCH", bad)).status, JSON.stringify(bad)).toBe(code);
    expect((await h.call("/api/v1/sources/11111111-1111-4111-8111-111111111111", "PATCH", {})).status).toBe(404);
  });

  it("a stopped check stops counting and keeps its history", async () => {
    const { page, component, source } = await setup();
    await h.db().query(
      "INSERT INTO component_checks_history(source_id,component_id,page_id,status) VALUES($1,$2,$3,'major_outage')",
      [source, component, page],
    );
    await h.db().query("UPDATE components SET status='major_outage' WHERE id=$1", [component]);
    expect((await h.call(`/api/v1/sources/${source}`, "PATCH", { enabled: false })).status).toBe(200);
    expect(await status(component)).toBe("unknown");
    expect(await scalar(h.db(), "SELECT count(*)::int FROM component_checks_history WHERE source_id=$1", [source])).toBe(1);
    // Started again, it counts from its next result, not from the old one.
    expect((await (await h.call(`/api/v1/sources/${source}`, "PATCH", { enabled: true })).json()).enabled).toBe(true);
    expect(await status(component)).toBe("unknown");
  });
});
