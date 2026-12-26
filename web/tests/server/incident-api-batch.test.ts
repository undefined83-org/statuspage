import { afterEach, describe, expect, it, vi } from "vitest";
import type { Queryable } from "../../src/lib/server/db";

vi.mock("../../src/lib/server/adapters/api-token", () => ({
  verify: vi.fn(),
}));

const { verify } = await import("../../src/lib/server/adapters/api-token");
const { integration } = await import("../../src/lib/server/incident-api");

const PAGE_ID = "10000000-0000-4000-8000-000000000001";
const KEY_HEX = "11".repeat(32);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

function authedRequest(path: string) {
  return new Request(`https://status.example/api/nextao/v1${path}`, {
    method: "GET",
    headers: {
      authorization: "Bearer spat_p_0123456789abcdef_secret",
      "x-status-page-id": PAGE_ID,
    },
  });
}

describe("integration list batching and origin fallback", () => {
  it("batches incident list hydration in 3 queries instead of 3*N and falls through blank public URL", async () => {
    vi.stubEnv("STATUS_PAGE_SESSION_KEY", KEY_HEX);
    vi.stubEnv("STATUS_PAGE_PUBLIC_URL", "   ");
    vi.stubEnv("ORIGIN", "https://fallback.example");
    vi.mocked(verify).mockResolvedValue({
      id: "tok-1",
      ident: "0123456789abcdef",
      scope: "read",
      page_id: PAGE_ID,
      reporter: null,
    });

    const ids = [
      "20000000-0000-4000-8000-000000000003",
      "20000000-0000-4000-8000-000000000002",
      "20000000-0000-4000-8000-000000000001",
    ];
    const ts = "2026-12-23T12:00:00.000000Z";
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("SELECT slug FROM pages")) return { rows: [{ slug: "acme" }] };
      if (sql.includes("FROM incidents WHERE page_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1"))
        return { rows: [{ id: ids[0], at: ts }] };
      if (sql.includes("FROM incidents WHERE page_id=$1 AND (created_at,id)<="))
        return { rows: ids.map((id) => ({ id, at: ts })) };
      if (sql.includes("FROM incidents i JOIN pages p"))
        return {
          rows: [...ids].reverse().map((id, idx) => ({
            id,
            page_id: PAGE_ID,
            title: `Incident ${idx + 1}`,
            status: "investigating",
            impact: "minor",
            reporter: null,
            slug: "acme",
            started_at: ts,
            created_at: ts,
            updated_at: ts,
            resolved_at: null,
            withdrawn_at: null,
            withdrawn_reason: null,
            postmortem_body: null,
            postmortem_updated_at: null,
            postmortem_published_at: null,
            started_after: null,
            started_before: null,
            resolved_after: null,
            resolved_before: null,
          })),
        };
      if (sql.includes("FROM incident_components ic"))
        return {
          rows: [{ incident_id: ids[1], id: "30000000-0000-4000-8000-000000000001", name: "API" }],
        };
      if (sql.includes("FROM incident_updates WHERE incident_id=ANY"))
        return {
          rows: [
            {
              incident_id: ids[0],
              id: "40000000-0000-4000-8000-000000000001",
              status: "investigating",
              body: "Looking into it",
              reporter: null,
              created_at: ts,
            },
          ],
        };
      return { rows: [] };
    });

    const response = await integration({ query } as unknown as Queryable, authedRequest("/incidents"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.incidents.map((item: { id: string }) => item.id)).toEqual(ids);
    expect(body.incidents[0].canonical_url).toBe(`https://fallback.example/acme/incidents/${ids[0]}`);
    expect(body.incidents[0].updates).toEqual([
      {
        id: "40000000-0000-4000-8000-000000000001",
        status: "investigating",
        body: "Looking into it",
        reporter: null,
        created_at: ts,
        text: "Looking into it",
        at: ts,
      },
    ]);
    expect(body.incidents[1].components).toEqual([
      { id: "30000000-0000-4000-8000-000000000001", name: "API" },
    ]);
    expect(body.incidents[1].component_ids).toEqual(["30000000-0000-4000-8000-000000000001"]);
    const detailQueries = query.mock.calls.filter(
      ([sql]) =>
        sql.includes("FROM incidents i JOIN pages p") ||
        sql.includes("FROM incident_components ic") ||
        sql.includes("FROM incident_updates"),
    );
    expect(detailQueries).toHaveLength(3);
  });

  it("batches maintenance list hydration in 2 queries instead of 2*N", async () => {
    vi.stubEnv("STATUS_PAGE_SESSION_KEY", KEY_HEX);
    vi.stubEnv("STATUS_PAGE_PUBLIC_URL", "https://status.example");
    vi.mocked(verify).mockResolvedValue({
      id: "tok-1",
      ident: "0123456789abcdef",
      scope: "read",
      page_id: PAGE_ID,
      reporter: null,
    });

    const ids = [
      "50000000-0000-4000-8000-000000000002",
      "50000000-0000-4000-8000-000000000001",
    ];
    const ts = "2026-12-23T12:00:00.000000Z";
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("SELECT slug FROM pages")) return { rows: [{ slug: "acme" }] };
      if (sql.includes("FROM maintenances WHERE page_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1"))
        return { rows: [{ id: ids[0], at: ts }] };
      if (sql.includes("FROM maintenances WHERE page_id=$1 AND (created_at,id)<="))
        return { rows: ids.map((id) => ({ id, at: ts })) };
      if (sql.includes("FROM maintenances m JOIN pages p"))
        return {
          rows: ids.map((id, idx) => ({
            id,
            page_id: PAGE_ID,
            title: `Window ${idx + 1}`,
            body: "Scheduled",
            status: "scheduled",
            slug: "acme",
            scheduled_start: ts,
            scheduled_end: ts,
            created_at: ts,
          })),
        };
      if (sql.includes("FROM maintenance_components mc"))
        return {
          rows: [{ maintenance_id: ids[0], id: "30000000-0000-4000-8000-000000000001", name: "DB" }],
        };
      return { rows: [] };
    });

    const response = await integration({ query } as unknown as Queryable, authedRequest("/maintenances"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.maintenances.map((item: { id: string }) => item.id)).toEqual(ids);
    expect(body.maintenances[0].components).toEqual([
      { id: "30000000-0000-4000-8000-000000000001", name: "DB" },
    ]);
    const detailQueries = query.mock.calls.filter(
      ([sql]) =>
        sql.includes("FROM maintenances m JOIN pages p") ||
        sql.includes("FROM maintenance_components mc"),
    );
    expect(detailQueries).toHaveLength(2);
  });
});
