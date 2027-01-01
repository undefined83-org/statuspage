import { createHash } from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import { enabled, harness, scalar } from "./support";
import { run_migrations, revert_migrations } from "@status-page/core/migrate";
import { history_view } from "../../src/lib/server/history";
import { load_incident } from "../../src/lib/server/pages";
import { public_status } from "../../src/lib/server/public-status";
import { integration } from "../../src/lib/server/incident-api";
import { closeDatabase } from "../../src/lib/server/db";
const base = {
  title: "Exact history",
  body: "Retained evidence",
  status: "resolved",
};
const ago = (ms: number) =>
  new Date(Date.now() - ms).toISOString().slice(0, 19);
const times = () => ({
  started_at: ago(3600_000) + ".123456Z",
  resolved_at: ago(1800_000) + ".654321Z",
});
const bounds = () => ({
  started_after: ago(4200_000) + ".000001Z",
  started_before: ago(3000_000) + ".000002Z",
  resolved_after: ago(2400_000) + ".000003Z",
  resolved_before: ago(1200_000) + ".000004Z",
});
describe.skipIf(!enabled)("#35 observed incident times — PostgreSQL 16", () => {
  const h = harness();
  async function fixture() {
    const p = await h.page(),
      t = await h.token(p.id, "incident:write", {
        agentId: "sre",
        name: "SRE",
      });
    const window = times();
    const payload = { ...base, ...window };
    const r = await h.nextao(
      p.id,
      t.token,
      "/incidents",
      "POST",
      payload,
      "create",
    );
    expect(r.status).toBe(201);
    return { p, t, payload, created: await r.json() };
  }
  async function counts() {
    return (
      await h.db()
        .query(`SELECT (SELECT count(*) FROM incidents)::int incidents,
      (SELECT count(*) FROM incident_updates)::int updates,(SELECT count(*) FROM audit_log)::int audit,
      (SELECT count(*) FROM incident_api_idempotency)::int keys,(SELECT count(*) FROM notification_outbox)::int mail`)
    ).rows[0];
  }
  it("creates exact historical resolution, echoes detail/list/write values, audits and corrects the same ID", async () => {
    const { p, t, payload, created } = await fixture(),
      first = created.incident;
    expect(created.capabilities).toEqual({
      incident_observed_window: 1,
      incident_observed_window_bounds: 1,
    });
    expect(first).toMatchObject({
      title: payload.title,
      status: payload.status,
      started_at: payload.started_at,
      resolved_at: payload.resolved_at,
      observed_window: null,
      updates: [{ body: base.body, status: "resolved" }],
    });
    expect(first.created_at > first.resolved_at).toBe(true);
    for (const path of ["/incidents?limit=1", `/incidents/${first.id}`]) {
      const v = await (await h.nextao(p.id, t.token, path)).json();
      expect(v.incident ?? v.incidents[0]).toEqual(first);
    }
    const correctedStart = ago(4000_000) + ".123457Z";
    const correction = {
      body: "Correct onset",
      status: "resolved",
      started_at: correctedStart,
    };
    const r = await h.nextao(
      p.id,
      t.token,
      `/incidents/${first.id}/updates`,
      "POST",
      correction,
      "correct",
    );
    expect(r.status).toBe(201);
    const second = (await r.json()).incident;
    expect(second).toMatchObject({
      id: first.id,
      started_at: correctedStart,
      resolved_at: first.resolved_at,
    });
    expect(second.updates).toHaveLength(2);
    expect(second.updates).toContainEqual(first.updates[0]);
    const audit = (
      await h
        .db()
        .query(
          "SELECT * FROM audit_log WHERE entity_id=$1 ORDER BY created_at,id",
          [first.id],
        )
    ).rows;
    expect(audit).toHaveLength(2);
    expect(audit[1]).toMatchObject({
      actor: `token:${t.row.ident}`,
      action: "update",
      entity_id: first.id,
      before: {
        started_at: first.started_at,
        resolved_at: first.resolved_at,
        observed_window: null,
      },
      after: {
        incident_id: first.id,
        update_id: second.updates[1].id,
        logical_key: "correct",
        deliver_notifications: false,
        started_at: correctedStart,
        resolved_at: first.resolved_at,
        observed_window: null,
      },
    });
    expect(audit[1].after.correction_at).toMatch(/\.\d{6}Z$/);
    expect(
      await scalar(
        h.db(),
        "SELECT count(*)::int FROM incident_api_idempotency",
      ),
    ).toBe(2);
    expect(
      await scalar(h.db(), "SELECT count(*)::int FROM notification_outbox"),
    ).toBe(0);
  });
  it("stores approximate windows without substituting exact timestamps, and audits merged corrections", async () => {
    const p = await h.page(),
      t = await h.token(p.id),
      window = bounds();
    const payload = {
      ...base,
      observed_window: {
        ...window,
        started_after: window.started_after.replace("Z", "+00:00"),
      },
    };
    const r = await h.nextao(
      p.id, t.token, "/incidents", "POST", payload, "bounded",
    );
    expect(r.status).toBe(201);
    const first = (await r.json()).incident;
    expect(first).toMatchObject({
      observed_window: window,
      started_at: null,
      resolved_at: null,
    });
    const list = await (
      await h.nextao(p.id, t.token, "/incidents?limit=1")
    ).json();
    expect(list.capabilities).toMatchObject({
      incident_observed_window: 1,
      incident_observed_window_bounds: 1,
    });
    expect(list.incidents).toEqual([first]);
    const detail = await (
      await h.nextao(p.id, t.token, `/incidents/${first.id}`)
    ).json();
    expect(detail.incident).toEqual(first);
    expect((await h.view(p.slug)).past.find((i: any) => i.id === first.id)?.meta)
      .toContain("duration unknown");

    const path = `/incidents/${first.id}/updates`;
    const newStartBound = ago(4000_000) + ".123456Z";
    const correction = {
      body: "Narrow the onset window",
      status: "resolved",
      observed_window: { started_after: newStartBound },
    };
    const corrected = await h.nextao(
      p.id, t.token, path, "POST", correction, "narrow",
    );
    expect(corrected.status).toBe(201);
    const second = await corrected.json();
    const merged = { ...window, started_after: newStartBound };
    expect(second.incident.observed_window).toEqual(merged);
    expect(second.incident.updates).toContainEqual(first.updates[0]);
    const retained = await h.nextao(
      p.id, t.token, path, "POST", { body: "More evidence", status: "resolved" }, "retain",
    );
    expect(retained.status).toBe(201);
    expect((await retained.json()).incident.observed_window).toEqual(merged);
    const audit = (
      await h.db().query(
        "SELECT before,after FROM audit_log WHERE entity_id=$1 ORDER BY created_at,id",
        [first.id],
      )
    ).rows;
    expect(audit).toMatchObject([
      { before: null, after: { observed_window: window } },
      { before: { observed_window: window }, after: { observed_window: merged } },
      { before: { observed_window: merged }, after: { observed_window: merged } },
    ]);

    const listener = await h.db().connect();
    const events: unknown[] = [];
    listener.on("notification", (event) => events.push(event));
    try {
      await listener.query("LISTEN page_events");
      const savedCounts = await counts();
      const replay = await h.nextao(p.id, t.token, path, "POST", {
        ...correction,
        observed_window: { started_after: newStartBound.replace("Z", "+00:00") },
      }, "narrow");
      expect(replay.headers.get("idempotency-replayed")).toBe("true");
      expect(await replay.json()).toEqual(second);
      const createReplay = await h.nextao(p.id, t.token, "/incidents", "POST", {
        ...payload,
        observed_window: {
          resolved_before: window.resolved_before,
          resolved_after: window.resolved_after,
          started_before: window.started_before,
          started_after: window.started_after,
        },
      }, "bounded");
      expect(createReplay.headers.get("idempotency-replayed")).toBe("true");
      expect((await createReplay.json()).incident).toEqual(first);
      const conflict = await h.nextao(p.id, t.token, path, "POST", {
        ...correction,
        observed_window: { started_after: newStartBound.replace("456Z", "457Z") },
      }, "narrow");
      expect(conflict.status).toBe(422);
      expect((await conflict.json()).error.code).toBe("idempotency_conflict");
      await listener.query("SELECT 1");
      expect(events).toHaveLength(0);
      expect(await counts()).toEqual(savedCounts);
    } finally {
      await listener.query("UNLISTEN *");
      listener.release();
    }
  });
  it("accepts a one-sided window, equal bounds and exact times on inclusive boundaries", async () => {
    const p = await h.page(),
      t = await h.token(p.id),
      exact = times();
    const r = await h.nextao(p.id, t.token, "/incidents", "POST", {
      ...base,
      ...exact,
      observed_window: {
        started_after: exact.started_at,
        started_before: exact.started_at,
        resolved_before: exact.resolved_at,
      },
    }, "inclusive");
    expect(r.status).toBe(201);
    expect((await r.json()).incident).toMatchObject({
      ...exact,
      observed_window: {
        started_after: exact.started_at,
        started_before: exact.started_at,
        resolved_before: exact.resolved_at,
      },
    });
  });
  it.each([
    ["null window", () => ({ observed_window: null })],
    ["array window", () => ({ observed_window: [] })],
    ["scalar window", () => ({ observed_window: "yesterday" })],
    ["null bound", () => ({ observed_window: { started_before: null } })],
    ["invalid calendar date", () => ({ observed_window: { started_after: "2026-02-30T00:00:00Z" } })],
    ["non-UTC offset", () => ({ observed_window: { started_after: ago(1000) + "+01:00" } })],
    ["excess fraction digits", () => ({ observed_window: { started_after: ago(1000) + ".1234567Z" } })],
    ["future bound", () => ({ observed_window: { resolved_before: ago(-3600_000) + "Z" } })],
    ["old bound", () => ({ observed_window: { started_after: ago(31 * 86400_000) + "Z" } })],
    ["reversed start bounds", () => {
      const second = ago(3600_000);
      return {
        observed_window: {
          started_after: second + ".000002Z",
          started_before: second + ".000001Z",
        },
      };
    }],
    ["reversed resolution bounds", () => ({
      observed_window: { resolved_after: ago(1200_000) + "Z", resolved_before: ago(1800_000) + "Z" },
    })],
    ["start lower bound after resolution upper bound", () => ({
      observed_window: { started_after: ago(1000) + "Z", resolved_before: ago(2000) + "Z" },
    })],
    ["exact start after latest possible resolution", () => ({
      started_at: ago(1000) + "Z", observed_window: { resolved_before: ago(2000) + "Z" },
    })],
    ["earliest possible start after exact resolution", () => ({
      resolved_at: ago(2000) + "Z", observed_window: { started_after: ago(1000) + "Z" },
    })],
    ["supplied exact start outside bounds", () => ({
      started_at: ago(3600_000) + "Z", observed_window: { started_after: ago(3200_000) + "Z" },
    })],
    ["supplied exact resolution outside bounds", () => ({
      resolved_at: ago(1800_000) + "Z", observed_window: { resolved_before: ago(2000_000) + "Z" },
    })],
    ["resolved bounds on active incident", () => ({
      status: "monitoring", observed_window: { resolved_after: ago(2000_000) + "Z" },
    })],
    ["unknown window key", () => ({ observed_window: { started_at: times().started_at } }), "invalid_request"],
  ] as const)("rejects %s on create and update", async (_label, fields, code: string = "invalid_incident_observed_window") => {
    const p = await h.page(),
      t = await h.token(p.id);
    const created = await h.nextao(p.id, t.token, "/incidents", "POST", {
      ...base, observed_window: { resolved_after: ago(6000_000) + "Z" },
    }, "seed");
    expect(created.status).toBe(201);
    const { incident } = await created.json();
    const before = await counts();
    for (const [path, payload] of [
      ["/incidents", base],
      [`/incidents/${incident.id}/updates`, { body: base.body, status: "resolved" }],
    ] as const) {
      const r = await h.nextao(p.id, t.token, path, "POST", { ...payload, ...fields() }, "invalid");
      expect(r.status).toBe(400);
      expect((await r.json()).error.code).toBe(code);
    }
    expect(await counts()).toEqual(before);
  });
  it("checks bounds against retained exact values and exact corrections against retained bounds", async () => {
    const { p, t, payload, created } = await fixture();
    const path = `/incidents/${created.incident.id}/updates`;
    const update = (fields: Record<string, unknown>, key: string) =>
      h.nextao(p.id, t.token, path, "POST", { body: "Correction", status: "resolved", ...fields }, key);
    const reject = async (fields: Record<string, unknown>) => {
      const before = await counts();
      const r = await update(fields, "invalid");
      expect(r.status).toBe(400);
      expect((await r.json()).error.code).toBe("invalid_incident_observed_window");
      expect(await counts()).toEqual(before);
    };
    await reject({ observed_window: { started_before: ago(4200_000) + "Z" } });
    await reject({ observed_window: { resolved_after: ago(1200_000) + "Z" } });
    const window = bounds();
    const accepted = await update({ observed_window: window }, "add-bounds");
    expect(accepted.status).toBe(201);
    expect((await accepted.json()).incident).toMatchObject({
      started_at: payload.started_at,
      resolved_at: payload.resolved_at,
      observed_window: window,
    });
    await reject({ started_at: ago(4800_000) + "Z" });
    await reject({ resolved_at: ago(600_000) + "Z" });
    const reopened = await update({ status: "monitoring" }, "reopen");
    expect(reopened.status).toBe(201);
    const { started_before, started_after } = window as Record<string, string>;
    const { incident: open } = await reopened.json();
    expect(open).toMatchObject({ started_at: payload.started_at, resolved_at: null });
    expect(open.observed_window).toEqual({ started_after, started_before });
  });
  it("merges a partial window under the row lock against the latest committed bound", async () => {
    const p = await h.page(),
      t = await h.token(p.id);
    const created = await h.nextao(p.id, t.token, "/incidents", "POST", {
      ...base, observed_window: { started_before: bounds().started_before },
    }, "lock-seed");
    expect(created.status).toBe(201);
    const { incident: { id } } = await created.json();
    const before = await counts();
    const held = await h.db().connect();
    try {
      await held.query("BEGIN");
      await held.query("SELECT id FROM incidents WHERE id=$1 FOR UPDATE", [id]);
      const pending = h.nextao(p.id, t.token, `/incidents/${id}/updates`, "POST", {
        body: "Partial correction",
        status: "resolved",
        observed_window: { started_after: ago(3600_000) + "Z" },
      }, "lock-correction");
      await held.query("UPDATE incidents SET started_before=$2 WHERE id=$1", [id, ago(4200_000) + "Z"]);
      await held.query("COMMIT");
      const r = await pending;
      expect(r.status).toBe(400);
      expect((await r.json()).error.code).toBe("invalid_incident_observed_window");
      expect(await counts()).toEqual(before);
    } finally {
      await held.query("ROLLBACK");
      held.release();
    }
  });
  it("reverts 0021 without rewriting incidents or deleting keys, audit evidence or updates", async () => {
    const { p, t, payload, created } = await fixture();
    const first = created.incident;
    const path = `/incidents/${first.id}/updates`;
    // Check the pre-0021 digest and seed the response shape it used.
    const reporter = await scalar(
      h.db(),
      "SELECT reporter FROM api_tokens WHERE id=$1",
      [t.row.id],
    );
    const legacyDigest = createHash("sha256")
      .update(JSON.stringify({
        method: "POST",
        route: "/api/nextao/v1/incidents",
        payload: {
          title: base.title,
          impact: "minor",
          body: base.body,
          status: base.status,
          component_ids: [],
          deliver_notifications: false,
          started_at: payload.started_at,
          resolved_at: payload.resolved_at,
          reporter,
        },
      }))
      .digest("hex");
    expect(
      await scalar(h.db(), "SELECT digest FROM incident_api_idempotency WHERE key='create'"),
    ).toBe(legacyDigest);
    await h.db().query(
      `UPDATE incident_api_idempotency
       SET response=response #- '{incident,observed_window}' #- '{capabilities,incident_observed_window_bounds}'
       WHERE key='create'`,
    );
    const correction = { body: "Add bounds", status: "resolved", observed_window: bounds() };
    const updated = await h.nextao(p.id, t.token, path, "POST", correction, "rollback-bounds");
    expect(updated.status).toBe(201);
    const snapshot = await updated.json();
    const before = await counts();
    const filenode = () => scalar(h.db(), "SELECT pg_relation_filenode('incidents')");
    const originalFilenode = await filenode();
    const storedColumns = () => scalar(h.db(), `SELECT count(*)::int
      FROM information_schema.columns WHERE table_name='incidents'
      AND column_name IN ('started_after','started_before','resolved_after','resolved_before')`);
    expect(await storedColumns()).toBe(4);
    await revert_migrations(h.db(), 20);
    try {
      expect(await storedColumns()).toBe(0);
      expect(await filenode()).toBe(originalFilenode);
      expect(await counts()).toEqual(before);
      const evidence = await scalar(h.db(),
        "SELECT after->'observed_window' FROM audit_log WHERE after->>'logical_key'='rollback-bounds'");
      expect(evidence).toEqual(correction.observed_window);
    } finally {
      await run_migrations(h.db());
    }
    expect(await storedColumns()).toBe(4);
    expect(await filenode()).toBe(originalFilenode);
    const detail = await (await h.nextao(p.id, t.token, `/incidents/${first.id}`)).json();
    expect(detail.incident).toEqual({ ...snapshot.incident, observed_window: null });
    const replay = await h.nextao(p.id, t.token, path, "POST", correction, "rollback-bounds");
    expect(replay.headers.get("idempotency-replayed")).toBe("true");
    expect(await replay.json()).toEqual(snapshot);
    const legacy = await h.nextao(p.id, t.token, "/incidents", "POST", payload, "create");
    expect(legacy.headers.get("idempotency-replayed")).toBe("true");
    expect((await legacy.json()).incident).toEqual(first);
    expect(await counts()).toEqual(before);
  });
  it("rejects partial corrections atomically and replays across mutable state, UTC variants and the rolling cutoff", async () => {
    const { p, t, payload, created } = await fixture(),
      first = created.incident;
    const path = `/incidents/${first.id}/updates`;
    const before = await counts();
    for (const partial of [
      { started_at: ago(900_000) + "Z" },
      { resolved_at: ago(7200_000) + "Z" },
    ]) {
      expect(
        (
          await h.nextao(
            p.id,
            t.token,
            path,
            "POST",
            { body: "bad", status: "resolved", ...partial },
            "bad",
          )
        ).status,
      ).toBe(400);
      expect(await counts()).toEqual(before);
      expect(
        (await (await h.nextao(p.id, t.token, `/incidents/${first.id}`)).json())
          .incident,
      ).toEqual(first);
    }
    const correction = {
      body: "Correction",
      status: "resolved",
      started_at: ago(4500_000) + "Z",
    };
    const accepted = await (
      await h.nextao(p.id, t.token, path, "POST", correction, "correct")
    ).json();
    // A later valid correction makes the old request invalid against retained resolution.
    const changed = {
      body: "Earlier window",
      status: "resolved",
      started_at: ago(9000_000) + "Z",
      resolved_at: ago(8000_000) + "Z",
    };
    expect(
      (await h.nextao(p.id, t.token, path, "POST", changed, "later")).status,
    ).toBe(201);
    await h
      .db()
      .query(
        "UPDATE incident_api_idempotency SET committed_at=now()-interval '40 days'",
      );
    const savedCounts = await counts();
    // The rolling age boundary is exercised with a real transaction in the next test.
    const replay = await h.nextao(
      p.id,
      t.token,
      path,
      "POST",
      {
        ...correction,
        started_at: correction.started_at.replace("Z", ".000000+00:00"),
      },
      "correct",
    );
    expect(replay.headers.get("idempotency-replayed")).toBe("true");
    expect(await replay.json()).toEqual(accepted);
    const createReplay = await h.nextao(
      p.id,
      t.token,
      "/incidents",
      "POST",
      { ...payload, started_at: payload.started_at.replace("Z", "+00:00") },
      "create",
    );
    expect(await createReplay.json()).toEqual(created);
    expect(
      (
        await h.nextao(
          p.id,
          t.token,
          path,
          "POST",
          {
            ...correction,
            started_at: correction.started_at.replace("Z", ".000001Z"),
          },
          "correct",
        )
      ).status,
    ).toBe(422);
    expect(await counts()).toEqual(savedCounts);
  });
  it("looks up replay before the rolling age policy, including changed-input conflict", async () => {
    const { p, t, payload, created } = await fixture();
    // Intercept only the policy clock while all authorization/locks/writes use
    // a real PostgreSQL client. No application time override is exposed.
    const updatePayload = {
      body: "Retained correction",
      status: "resolved",
      started_at: payload.started_at,
      observed_window: { started_after: payload.started_at },
    };
    const updatePath = `/incidents/${created.incident.id}/updates`;
    const updateResponse = await (
      await h.nextao(
        p.id,
        t.token,
        updatePath,
        "POST",
        updatePayload,
        "correction-before-cutoff",
      )
    ).json();
    const client = await h.db().connect(),
      query = client.query.bind(client);
    (client as any).query = (sql: string, args?: any[]) =>
      sql.includes("to_char(clock_timestamp() AT TIME ZONE")
        ? Promise.resolve({
            rows: [
              {
                at: new Date(Date.now() + 31 * 86400_000)
                  .toISOString()
                  .replace(/\.\d{3}Z$/, ".000000Z"),
              },
            ],
            rowCount: 1,
          })
        : query(sql, args);
    const call = (payload: unknown, key: string, path = "/incidents") =>
      integration(
        client,
        new Request("https://status.example/api/nextao/v1" + path, {
          method: "POST",
          headers: {
            authorization: `Bearer ${t.token}`,
            "x-status-page-id": p.id,
            "idempotency-key": key,
            "content-type": "application/json",
          },
          body: JSON.stringify(payload),
        }),
      );
    try {
      expect(await (await call(payload, "create")).json()).toEqual(created);
      expect(
        (await call({ ...payload, body: "Changed" }, "create")).status,
      ).toBe(422);
      expect((await call(payload, "new-old")).status).toBe(400);
      expect(
        await (
          await call(updatePayload, "correction-before-cutoff", updatePath)
        ).json(),
      ).toEqual(updateResponse);
      expect(
        (
          await call(
            { ...updatePayload, body: "Changed" },
            "correction-before-cutoff",
            updatePath,
          )
        ).status,
      ).toBe(422);
      expect(
        (await call(updatePayload, "new-old-update", updatePath)).status,
      ).toBe(400);
    } finally {
      (client as any).query = query;
      client.release();
    }
  });
  it("rejects invalid, future, old and reversed exact times on both routes without mutations", async () => {
    const { p, t, created } = await fixture(),
      path = `/incidents/${created.incident.id}/updates`,
      before = await counts();
    const invalid = [
      { started_at: null },
      { started_at: "2026-02-30T00:00:00Z" },
      { started_at: ago(-3600_000) + "Z" },
      { resolved_at: ago(31 * 86400_000) + "Z" },
      { started_at: ago(1000) + "Z", resolved_at: ago(2000) + "Z" },
      { status: "monitoring", resolved_at: ago(1000) + "Z" },
    ];
    for (const fields of invalid)
      for (const route of ["/incidents", path]) {
        const payload =
          route === "/incidents"
            ? { ...base, ...fields }
            : { body: "Invalid", status: "resolved", ...fields };
        expect(
          (await h.nextao(p.id, t.token, route, "POST", payload, "invalid"))
            .status,
        ).toBe(400);
        expect(await counts()).toEqual(before);
      }
  });
  it("historical resolution without onset stays null through updates, public detail/history/cards/JSON", async () => {
    const p = await h.page(),
      t = await h.token(p.id),
      resolved_at = ago(1800_000) + ".654321Z";
    const r = await h.nextao(
      p.id,
      t.token,
      "/incidents",
      "POST",
      { ...base, resolved_at },
      "unknown-start",
    );
    expect(r.status).toBe(201);
    const first = (await r.json()).incident;
    expect(first.started_at).toBeNull();
    expect(first.resolved_at).toBe(resolved_at);
    const update = await h.nextao(
      p.id,
      t.token,
      `/incidents/${first.id}/updates`,
      "POST",
      { body: "More evidence", status: "resolved" },
      "evidence",
    );
    expect((await update.json()).incident.started_at).toBeNull();
    const history = await history_view(h.db(), p.id),
      cards = (await h.view(p.slug)).past;
    const entry = history.months
      .flatMap((m) => m.entries)
      .find((e) => e.id === first.id)!;
    expect(entry.meta).toContain("duration unknown");
    expect(cards.find((i: any) => i.id === first.id)?.meta).toContain(
      "duration unknown",
    );
    vi.stubEnv("DATABASE_URL", h.db().options.connectionString!);
    try {
      expect((await load_incident(p.slug, first.id)).incident.meta).toContain(
        "duration unknown",
      );
    } finally {
      await closeDatabase();
    }
    const machine = await (
      await public_status(
        h.db(),
        new Request(`https://status.example/${p.slug}/api/v2/incidents.json`),
        { slug: p.slug, endpoint: "incidents.json" },
      )
    ).json();
    expect(machine.incidents[0]).toMatchObject({
      started_at: null,
      resolved_at,
    });
    expect(JSON.stringify([entry, cards, machine])).not.toContain("0m");
  });
  it("keeps exact positive microsecond durations in every public renderer", async () => {
    const p = await h.page(),
      t = await h.token(p.id),
      second = ago(3600_000);
    const payload = {
      ...base,
      started_at: second + ".123456Z",
      resolved_at: second + ".123457Z",
    };
    const response = await h.nextao(
      p.id,
      t.token,
      "/incidents",
      "POST",
      payload,
      "microsecond",
    );
    expect(response.status).toBe(201);
    const id = (await response.json()).incident.id;
    const entry = (await history_view(h.db(), p.id)).months
      .flatMap((m) => m.entries)
      .find((e) => e.id === id)!;
    expect(entry.meta).toContain("<1m");
    expect(
      (await h.view(p.slug)).past.find((i: any) => i.id === id)?.meta,
    ).toContain("<1m");
    vi.stubEnv("DATABASE_URL", h.db().options.connectionString!);
    try {
      expect((await load_incident(p.slug, id)).incident.meta).toContain("<1m");
    } finally {
      await closeDatabase();
    }
    const machine = await (
      await public_status(
        h.db(),
        new Request(`https://status.example/${p.slug}/api/v2/incidents.json`),
        { slug: p.slug, endpoint: "incidents.json" },
      )
    ).json();
    expect(machine.incidents[0]).toMatchObject({
      started_at: payload.started_at,
      resolved_at: payload.resolved_at,
    });
  });
  it("retains an unknown resolution when NextAO or admin appends evidence to a resolved incident", async () => {
    const p = await h.page(),
      t = await h.token(p.id),
      started_at = times().started_at;
    const response = await h.nextao(
      p.id,
      t.token,
      "/incidents",
      "POST",
      { ...base, started_at },
      "unknown-resolution",
    );
    expect(response.status).toBe(201);
    const first = (await response.json()).incident;
    expect(first).toMatchObject({
      started_at,
      resolved_at: null,
      status: "resolved",
    });
    const appended = await h.nextao(
      p.id,
      t.token,
      `/incidents/${first.id}/updates`,
      "POST",
      { body: "Evidence", status: "resolved" },
      "evidence",
    );
    expect((await appended.json()).incident.resolved_at).toBeNull();
    expect(
      (
        await h.call(`/api/v1/incidents/${first.id}/updates`, "POST", {
          body: "Admin evidence",
          status: "resolved",
        })
      ).status,
    ).toBe(201);
    expect(
      (await (await h.nextao(p.id, t.token, `/incidents/${first.id}`)).json())
        .incident,
    ).toMatchObject({ started_at, resolved_at: null });
    const entry = (await history_view(h.db(), p.id)).months
      .flatMap((m) => m.entries)
      .find((e) => e.id === first.id)!;
    expect(entry.meta).toContain("duration unknown");
    expect(
      (await h.view(p.slug)).past.find((i: any) => i.id === first.id)?.meta,
    ).toContain("duration unknown");
  });
  it("merges against the committed row under lock, rejecting a now-contradictory partial correction", async () => {
    const { p, t, created } = await fixture(),
      id = created.incident.id;
    const held = await h.db().connect();
    await held.query("BEGIN");
    await held.query("SELECT id FROM incidents WHERE id=$1 FOR UPDATE", [id]);
    // The request would fit the original resolution, but not the next committed one.
    const pending = h.nextao(
      p.id,
      t.token,
      `/incidents/${id}/updates`,
      "POST",
      {
        body: "Concurrent partial",
        status: "resolved",
        started_at: ago(2700_000) + "Z",
      },
      "concurrent",
    );
    try {
      await held.query(
        "UPDATE incidents SET started_at=$2,resolved_at=$3 WHERE id=$1",
        [id, ago(7200_000) + "Z", ago(5400_000) + "Z"],
      );
      await held.query("COMMIT");
      expect((await pending).status).toBe(400);
      expect(
        await scalar(
          h.db(),
          "SELECT count(*)::int FROM incident_updates WHERE incident_id=$1",
          [id],
        ),
      ).toBe(1);
      expect(
        await scalar(
          h.db(),
          "SELECT count(*)::int FROM incident_api_idempotency WHERE key='concurrent'",
        ),
      ).toBe(0);
    } finally {
      await held.query("ROLLBACK");
      held.release();
    }
  });
  it("rolls back correction/update/key/audit/page event together and defaults notification intent false with subscribers", async () => {
    const { p, t, created } = await fixture(),
      id = created.incident.id,
      path = `/incidents/${id}/updates`;
    const subscriber = (
      await h
        .db()
        .query(
          "INSERT INTO subscribers(page_id,email,state,verified_at) VALUES($1,'observed@example.test','confirmed',now()) RETURNING id",
          [p.id],
        )
    ).rows[0].id;
    await h
      .db()
      .query(
        "INSERT INTO subscriptions(page_id,subscriber_id,component_id) VALUES($1,$2,NULL)",
        [p.id, subscriber],
      );
    const listener = await h.db().connect(),
      events: string[] = [];
    await listener.query("LISTEN page_events");
    listener.on("notification", (n) => {
      if (n.payload) events.push(n.payload);
    });
    const correction = {
      body: "Atomic correction",
      status: "resolved",
      started_at: ago(4500_000) + ".000001Z",
      deliver_notifications: false,
    };
    const before = await counts();
    for (const table of ["audit_log", "incident_api_idempotency"]) {
      const condition =
        table === "audit_log"
          ? `NEW.entity_id='${id}'::uuid`
          : "NEW.key='atomic'";
      await h.db()
        .query(`CREATE FUNCTION reject_observed_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF ${condition} THEN RAISE EXCEPTION 'test durable write failure'; END IF; RETURN NEW; END $$;
        CREATE TRIGGER reject_observed_write BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION reject_observed_write()`);
      try {
        expect(
          (await h.nextao(p.id, t.token, path, "POST", correction, "atomic"))
            .status,
        ).toBe(503);
        expect(await counts()).toEqual(before);
        expect(
          (await (await h.nextao(p.id, t.token, `/incidents/${id}`)).json())
            .incident,
        ).toEqual(created.incident);
        await listener.query("SELECT 1");
        expect(events).toHaveLength(0);
      } finally {
        await h
          .db()
          .query(
            `DROP TRIGGER reject_observed_write ON ${table}; DROP FUNCTION reject_observed_write()`,
          );
      }
    }
    try {
      const first = await (
        await h.nextao(p.id, t.token, path, "POST", correction, "atomic")
      ).json();
      await listener.query("SELECT 1");
      expect(events).toHaveLength(1);
      const saved = await counts();
      const replay = await h.nextao(
        p.id,
        t.token,
        path,
        "POST",
        correction,
        "atomic",
      );
      expect(await replay.json()).toEqual(first);
      await listener.query("SELECT 1");
      expect(events).toHaveLength(1);
      expect(await counts()).toEqual(saved);
      expect(saved.mail).toBe(0);
      const omitted = {
        body: "Default notification intent",
        status: "resolved",
      };
      expect(
        (await h.nextao(p.id, t.token, path, "POST", omitted, "default-false"))
          .status,
      ).toBe(201);
      expect(
        await scalar(h.db(), "SELECT count(*)::int FROM notification_outbox"),
      ).toBe(0);
    } finally {
      await listener.query("UNLISTEN *");
      listener.release();
    }
  });
  it("clears retained resolution bounds when reopened via admin API so a later NextAO resolution succeeds", async () => {
    const p = await h.page(),
      t = await h.token(p.id),
      window = bounds(),
      exact = times();
    const created = await h.nextao(
      p.id,
      t.token,
      "/incidents",
      "POST",
      { ...base, ...exact, observed_window: window },
      "admin-reopen-seed",
    );
    expect(created.status).toBe(201);
    const { id } = (await created.json()).incident;

    const stillResolved = await h.call(`/api/v1/incidents/${id}/updates`, "POST", {
      status: "resolved",
      body: "Follow-up note while resolved.",
    });
    expect(stillResolved.status).toBe(201);
    expect(
      (await (await h.nextao(p.id, t.token, `/incidents/${id}`)).json())
        .incident.observed_window,
    ).toEqual(window);

    const reopen = await h.call(`/api/v1/incidents/${id}/updates`, "POST", {
      status: "investigating",
      body: "Problem returned.",
    });
    expect(reopen.status).toBe(201);

    const open = (
      await (await h.nextao(p.id, t.token, `/incidents/${id}`)).json()
    ).incident;
    expect(open).toMatchObject({
      status: "investigating",
      started_at: exact.started_at,
      resolved_at: null,
    });
    expect(open.observed_window).toEqual({
      started_after: window.started_after,
      started_before: window.started_before,
    });

    const resolvedAgain = await h.nextao(
      p.id,
      t.token,
      `/incidents/${id}/updates`,
      "POST",
      { status: "resolved", body: "Recovered again." },
      "admin-reopen-resolve",
    );
    expect(resolvedAgain.status).toBe(201);
    const after = (await resolvedAgain.json()).incident;
    expect(after.status).toBe("resolved");
    expect(after.resolved_at).not.toBeNull();
    expect(after.resolved_at > window.resolved_before).toBe(true);
    expect(after.observed_window).toEqual({
      started_after: window.started_after,
      started_before: window.started_before,
    });
  });
  it("rolls back non-lossily, retains timelines/keys/audits and refuses to fabricate unknown starts", async () => {
    const { p, t, created } = await fixture(),
      first = created.incident,
      before = await counts();
    await revert_migrations(h.db(), 16);
    await run_migrations(h.db());
    expect(await counts()).toEqual(before);
    expect(
      (await (await h.nextao(p.id, t.token, `/incidents/${first.id}`)).json())
        .incident,
    ).toEqual(first);
    await h.nextao(
      p.id,
      t.token,
      "/incidents",
      "POST",
      { ...base, resolved_at: times().resolved_at },
      "unknown",
    );
    const retained = await counts();
    await expect(revert_migrations(h.db(), 16)).rejects.toThrow();
    expect(await counts()).toEqual(retained);
  });
});
