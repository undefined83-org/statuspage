import { afterEach, describe, expect, it, vi } from "vitest";
import type { Queryable } from "../../src/lib/server/db";
import {
  incident_feed, public_origin, public_route, public_status, statuspage_state, xml_escape,
  type PublicIncident,
} from "../../src/lib/server/public-status";
import { HttpError } from "../../src/lib/server/http";

afterEach(() => vi.unstubAllEnvs());
describe("Statuspage field mapping", () => {
  it.each([
    ["operational", "operational", "none"],
    ["degraded", "degraded_performance", "minor"],
    ["partial_outage", "partial_outage", "major"],
    ["major_outage", "major_outage", "critical"],
    ["maintenance", "under_maintenance", "none"],
    ["unknown", "degraded_performance", "minor"],
  ])("maps %s to component %s and indicator %s", (state, component, indicator) => {
    expect(statuspage_state("component", state)).toBe(component);
    expect(statuspage_state("indicator", state)).toBe(indicator);
  });
  it("preserves incident impacts and lifecycles, and maintenance states", () => {
    for (const value of ["none", "minor", "major", "critical"])
      expect(statuspage_state("impact", value)).toBe(value);
    for (const value of ["investigating", "identified", "monitoring", "resolved"])
      expect(statuspage_state("incident", value)).toBe(value);
    for (const value of ["scheduled", "in_progress", "verifying", "completed"])
      expect(statuspage_state("maintenance", value)).toBe(value);
    expect(statuspage_state("component", "future-state")).toBe("degraded_performance");
    expect(statuspage_state("indicator", "future-state")).toBe("minor");
  });
});
describe("XML incident feeds", () => {
  it("escapes text and attributes, removes XML-invalid controls and keeps Unicode", () => {
    expect(xml_escape(`<&>"'\u0000\u0001\u0008\u000b\u000c\u001f\ufffe\uffff\udfff\ud800\t\n\r🌍 café`))
      .toBe("&lt;&amp;&gt;&quot;&apos;\t\n\r🌍 café");
    expect(xml_escape("&lt;script&gt;")).toBe("&amp;lt;script&amp;gt;");
  });
  const item: PublicIncident = {
    id: "incident-id", name: '<outage & "recovery">', status: "resolved",
    created_at: "2026-10-01T01:00:00.000Z", updated_at: "2026-10-01T02:00:00.000Z",
    started_at: "2026-10-01T01:00:00.000Z", monitoring_at: null,
    resolved_at: "2026-10-01T02:00:00.000Z", impact: "minor", page_id: "page-id",
    shortlink: "https://status.example/incidents/incident-id", components: [], reminder_intervals: null,
    incident_updates: [{
      id: "update-id", status: "resolved", body: '<script>alert("x")</script> & done\u0001',
      incident_id: "incident-id", created_at: "2026-10-01T02:00:00.000Z",
      updated_at: "2026-10-01T02:00:00.000Z", display_at: "2026-10-01T02:00:00.000Z",
      affected_components: null, custom_tweet: null, tweet_id: null,
    }],
  };
  it.each(["history.rss", "history.atom"] as const)("uses a stable permalink ID and escaped plain text in %s", (format) => {
    const xml = incident_feed(format, {
      name: 'A & "B"', url: "https://status.example", updated_at: "2026-09-01T00:00:00.000Z",
    }, [item]);
    expect(xml).toContain("&lt;outage &amp; &quot;recovery&quot;&gt;");
    expect(xml).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; done");
    expect(xml).not.toContain("<script>");
    expect(xml).not.toContain("\u0001");
    expect(xml).toContain(format === "history.rss"
      ? `<guid isPermaLink="true">${item.shortlink}</guid>` : `<id>${item.shortlink}</id>`);
    expect(xml).toContain(format === "history.rss"
      ? "Thu, 01 Oct 2026 02:00:00 GMT" : `<updated>${item.updated_at}</updated>`);
  });
});
describe("public routing and origin", () => {
  it("distinguishes root and slug routes and leaves other namespaces alone", () => {
    expect(public_route("/api/v2/summary.json")).toEqual({ slug: null, endpoint: "summary.json" });
    expect(public_route("/a%20b/api/v2/incidents/unresolved.json"))
      .toEqual({ slug: "a b", endpoint: "incidents/unresolved.json" });
    expect(public_route("/history.rss")).toEqual({ slug: null, endpoint: "history.rss" });
    expect(public_route("/other/history.atom")).toEqual({ slug: "other", endpoint: "history.atom" });
    expect(public_route("/api/nextao/v1/incidents")).toBeNull();
    expect(public_route("/history")).toBeNull();
  });
  it("requires configuration and refuses unsafe public origins", () => {
    for (const key of ["STATUS_PAGE_PUBLIC_URL", "ORIGIN", "PUBLIC_BASE_URL"]) vi.stubEnv(key, undefined);
    expect(public_origin).toThrow(HttpError);
    // Built at runtime so the fixture is not a literal password-in-URL for gitleaks.
    const withCredentials = Object.assign(new URL("https://status.example"), { username: "user", password: "pw" }).href;
    for (const url of ["http://status.example", withCredentials, "file:///tmp/status", "broken"]){
      vi.stubEnv("STATUS_PAGE_PUBLIC_URL", url);
      expect(public_origin).toThrow(HttpError);
    }
    vi.stubEnv("STATUS_PAGE_PUBLIC_URL", "https://status.example/ignored");
    expect(public_origin()).toBe("https://status.example");
    vi.stubEnv("STATUS_PAGE_PUBLIC_URL", undefined);
    vi.stubEnv("ORIGIN", "http://127.0.0.1:3000");
    expect(public_origin()).toBe("http://127.0.0.1:3000");
    vi.stubEnv("STATUS_PAGE_PUBLIC_URL", "   ");
    expect(public_origin()).toBe("http://127.0.0.1:3000");
  });
  it("rejects unsupported methods and unknown endpoints before querying", async () => {
    const query = vi.fn(), db = { query } as unknown as Queryable;
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"])
      await expect(public_status(db, new Request("https://untrusted.example/api/v2/status.json", { method }), {
        slug: null, endpoint: "status.json",
      })).rejects.toMatchObject({ status: 405, headers: { allow: "GET,HEAD" } });
    await expect(public_status(db, new Request("https://untrusted.example"), {
      slug: "test", endpoint: "secret.json",
    })).rejects.toMatchObject({ status: 404 });
    expect(query).not.toHaveBeenCalled();
  });
  it("never reads request headers or cookies and preserves the unknown banner description", async () => {
    vi.stubEnv("STATUS_PAGE_PUBLIC_URL", "https://configured.example");
    const at = new Date("2026-10-01T00:00:00Z");
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ id: "page", name: "Example", updated_at: at }] })
      .mockResolvedValueOnce({ rows: [{ id: "c", name: "API", status: "unknown", created_at: at, updated_at: at }] })
      .mockResolvedValueOnce({ rows: [] });
    const request = new Request("https://untrusted.example/test/api/v2/status.json");
    Object.defineProperty(request, "headers", { get() { throw new Error("cookies/headers read"); } });
    const response = await public_status({ query } as unknown as Queryable, request, {
      slug: "test", endpoint: "status.json",
    });
    expect(await response.json()).toMatchObject({
      page: { url: "https://configured.example/test", time_zone: "Etc/UTC" },
      status: { indicator: "minor", description: "Status Unknown" },
    });
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("set-cookie")).toBeNull();
  });
});
