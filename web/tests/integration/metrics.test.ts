import { publicMetrics } from "../../src/lib/server/public-metrics";
import { randomUUID } from "node:crypto";
import { admin } from "../../src/lib/server/admin";
import { Realtime } from "../../src/lib/server/realtime";
import { describe, expect, it } from "vitest";
import { revert_migrations, run_migrations } from "@status-page/core/migrate";
import { enabled, harness } from "./support";

const day = 86400;
const now = () => Math.floor(Date.now() / 1000);
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

describe.skipIf(!enabled)("admin metrics — PostgreSQL 16", () => {
  const h = harness();
  const list = (page: string) => `/api/v1/pages/${page}/metrics`;
  async function create(page: string, fields = {}) {
    const response = await h.call(list(page), "POST", { name: "Latency", ...fields });
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const metric = await response.json();
    const path = `/api/v1/metrics/${metric.id}`;
    return { metric, path, data: path + "/data" };
  }

  it("keeps charts private until opt-in and bounds readings per page and hour", async () => {
    const page = await h.page(), other = await h.page();
    const { metric, path, data } = await create(page.id);
    expect(metric.show_on_page).toBe(false);
    expect(await publicMetrics(h.db(), page.id)).toEqual([]);
    expect((await h.call(path, "PATCH", { show_on_page: "true" })).status).toBe(400);
    expect((await h.call(path, "PATCH", { show_on_page: true })).status).toBe(200);
    expect((await h.call(path, "PATCH", { suffix: "ms" })).status).toBe(200);
    const timestamp = now();
    const points = [87000, 3660, 120, 60].map(value => ({ value, timestamp: timestamp - value }));
    expect((await h.call(data, "POST", { data: points })).status).toBe(201);
    expect(await publicMetrics(h.db(), other.id)).toEqual([]);
    const charts = await publicMetrics(h.db(), page.id);
    expect(charts).toMatchObject([{ name: "Latency", suffix: "ms",
      samples: [{ hour: 1, value: 3660 }, { hour: 0, value: 60 }] }]);
    expect((await h.call(path, "PATCH", { show_on_page: false })).status).toBe(200);
    expect(await publicMetrics(h.db(), page.id)).toEqual([]);
    expect(await (await h.call(data + "?from=" + iso(timestamp - 90000))).json()).toHaveLength(4);
  });

  it("creates, lists, updates and deletes a metric and audits each mutation", async () => {
    const p = await h.page();
    expect((await h.call(list(p.id), "GET", undefined, {})).status).toBe(401);
    expect(await (await h.call(list(p.id))).json()).toEqual([]);
    const { metric, path, data } = await create(p.id);
    expect(metric).toMatchObject({
      page_id: p.id, name: "Latency", suffix: "", decimal_places: 0, y_axis_min: null, y_axis_max: null,
    });
    expect(await (await h.call(list(p.id))).json()).toEqual([{ ...metric, last_point: null }]);
    const fields = { name: "API latency", suffix: "ms", decimal_places: 2, y_axis_min: 0, y_axis_max: 100 };
    const patch = await h.call(path, "PATCH", fields);
    expect(patch.status).toBe(200);
    expect(await patch.json()).toMatchObject(fields);
    expect((await h.call(path, "PATCH", { y_axis_max: 0 })).status).toBe(400);
    const timestamp = now() - 10;
    expect((await h.call(data, "POST", { data: { timestamp, value: 23 } })).status).toBe(201);
    expect(await (await h.call(list(p.id))).json()).toMatchObject([
      { ...fields, last_point: { ts: iso(timestamp), value: 23 } },
    ]);
    const deleted = await h.call(path, "DELETE");
    expect(deleted.status).toBe(204);
    expect(deleted.headers.get("cache-control")).toBe("private, no-store");
    expect((await h.call(path, "DELETE")).status).toBe(404);
    expect(await (await h.call(list(p.id))).json()).toEqual([]);
    expect((await h.db().query("SELECT * FROM metric_points")).rows).toEqual([]);
    const { rows } = await h.db().query(
      "SELECT * FROM audit_log WHERE page_id=$1 ORDER BY created_at", [p.id],
    );
    expect(rows).toHaveLength(4);
    expect(rows.map((r) => r.action)).toEqual(["create", "update", "submit_data", "delete"]);
    for (const row of rows)
      expect(row).toMatchObject({ actor: "token:service", entity_type: "metric", entity_id: metric.id });
    expect(rows[2].after).toEqual({ count: 1 });
  });

  it("matches webhook authorization for a page-bound admin token", async () => {
    const p = await h.page();
    const { path, data } = await create(p.id);
    const token = await h.token(p.id, "admin");
    const auth = { authorization: `Bearer ${token.token}` };
    const webhook = await h.call(`/api/v1/pages/${p.id}/webhook`, "GET", undefined, auth);
    expect(webhook.status).toBe(401);
    for (const [url, method, payload] of [
      [list(p.id), "GET", undefined], [list(p.id), "POST", { name: "Other" }],
      [path, "PATCH", {}], [path, "DELETE", undefined],
      [data, "GET", undefined], [data, "POST", {}],
    ] as const) expect((await h.call(url, method, payload, auth)).status).toBe(webhook.status);
  });

  it("returns 404 for unknown pages and metrics", async () => {
    const missingPage = list(randomUUID());
    const missingMetric = `/api/v1/metrics/${randomUUID()}`;
    expect((await h.call(missingPage)).status).toBe(404);
    expect((await h.call(missingPage, "POST", { name: "Latency" })).status).toBe(404);
    expect((await h.call(missingMetric, "PATCH", {})).status).toBe(404);
    expect((await h.call(missingMetric, "DELETE")).status).toBe(404);
    expect((await h.call(missingMetric + "/data")).status).toBe(404);
    expect((await h.call(missingMetric + "/data", "POST", {})).status).toBe(404);
  });

  it("upserts batches, retains the last duplicate, and prunes only the submitted metric", async () => {
    const p = await h.page();
    const { metric, data } = await create(p.id);
    const other = await create(p.id);
    const timestamp = now() - 20;
    await h.db().query(
      "INSERT INTO metric_points(metric_id,page_id,ts,value) VALUES ($1,$3,$4,1),($2,$3,$4,2)",
      [metric.id, other.metric.id, p.id, iso(timestamp - 28 * day)],
    );
    const payload = { timestamp, value: 5 };
    expect((await h.call(data, "POST", { data: payload })).status).toBe(201);
    const batch = await h.call(data, "POST", { data: [
      { ...payload, value: 6 }, { timestamp: timestamp - 1, value: 2 }, { ...payload, value: 7 },
    ] });
    expect(batch.status).toBe(201);
    expect(await batch.json()).toEqual({ accepted: 3 });
    expect(await (await h.call(data)).json()).toEqual([
      { ts: iso(timestamp - 1), value: 2 }, { ts: iso(timestamp), value: 7 },
    ]);
    const { rows } = await h.db().query(
      "SELECT metric_id FROM metric_points WHERE ts=$1", [iso(timestamp - 28 * day)],
    );
    expect(rows).toEqual([{ metric_id: other.metric.id }]);
    const audits = await h.db().query("SELECT after FROM audit_log WHERE action='submit_data' ORDER BY created_at");
    expect(audits.rows).toEqual([{ after: { count: 1 } }, { after: { count: 3 } }]);
  });

  it("rejects invalid points atomically with clear errors", async () => {
    const { data } = await create((await h.page()).id);
    const timestamp = now() - 10;
    const good = { timestamp, value: 1 };
    for (const [payload, message] of [
      [[good, { ...good, timestamp: timestamp - 28 * day }], /28 days/],
      [[good, { ...good, timestamp: timestamp + 360 }], /5 minutes/],
      [[good, { ...good, timestamp: "bad" }], /timestamp/],
      [[good, { ...good, value: "bad" }], /finite number/],
      [[good, null], /timestamp/],
      [[], /3000/],
      [Array(3001).fill(good), /3000/],
    ] as const) {
      const response = await h.call(data, "POST", { data: payload });
      expect(response.status).toBe(400);
      expect(await response.text()).toMatch(message);
    }
    const response = await h.call(data, "POST");
    expect(response.status).toBe(415);
    await expect(admin(h.db(), new Request(`https://status.example${data}`, {
      method: "POST",
      headers: { authorization: "Bearer test-admin-token-secret", "content-type": "application/json" },
      body: `{"data":[${JSON.stringify(good)},{"timestamp":${timestamp},"value":1e999}]}`,
    }))).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/finite number/) });
    expect(await (await h.call(data)).json()).toEqual([]);
    expect((await h.db().query("SELECT * FROM audit_log WHERE action='submit_data'")).rowCount).toBe(0);
  });

  it("validates metric settings and inclusive, bounded ISO ranges", async () => {
    const p = await h.page();
    for (const fields of [
      { name: "" }, { name: "x".repeat(101) }, { suffix: "x".repeat(21) },
      { decimal_places: -1 }, { decimal_places: 5 }, { decimal_places: 1.5 },
      { y_axis_min: "0" }, { y_axis_max: 0, y_axis_min: 1 },
    ]) expect((await h.call(list(p.id), "POST", { name: "Latency", ...fields })).status).toBe(400);
    const { metric, data } = await create(p.id);
    const timestamp = now() - 10;
    await h.call(data, "POST", { data: [0, -2 * day, -10].map((delta) => ({
      timestamp: timestamp + delta, value: delta,
    })) });
    expect(await (await h.call(data)).json()).toEqual([
      { ts: iso(timestamp - 10), value: -10 }, { ts: iso(timestamp), value: 0 },
    ]);
    expect(await (await h.call(`${data}?from=${iso(timestamp - 2 * day)}&to=${iso(timestamp - 10)}`)).json())
      .toEqual([{ ts: iso(timestamp - 2 * day), value: -2 * day }, { ts: iso(timestamp - 10), value: -10 }]);
    for (const query of [
      "from=not-a-date", "to=2026-02-30", "to=", `from=${iso(timestamp)}&to=${iso(timestamp - 1)}`,
      `from=${iso(timestamp - 29 * day)}&to=${iso(timestamp)}`,
    ]) expect((await h.call(`${data}?${query}`)).status).toBe(400);
    await h.db().query(`
      INSERT INTO metric_points(metric_id,page_id,ts,value)
      SELECT $1,$2,$3::timestamptz - n * interval '1 millisecond',n FROM generate_series(1,10001) g(n)
    `, [metric.id, p.id, iso(timestamp - 60)]);
    expect(await (await h.call(data)).json()).toHaveLength(10000);
  });

  it("notifies page_events when visible metrics change so the public page cache clears", async () => {
    const p = await h.page();
    const rt = new Realtime(h.db());
    await rt.start();
    const events: Array<{ page_id: string; id: string; kind: string; op: string; slug: string }> = [];
    let clears = 0;
    const stopAny = rt.broadcaster.onAny(() => { clears++; });
    const stopSub = rt.broadcaster.subscribe(p.id, (u) => {
      if (u) events.push(u.event);
    });
    const waitFor = async (count: number) => {
      const deadline = Date.now() + 1500;
      while (events.length < count && Date.now() < deadline)
        await new Promise((r) => setTimeout(r, 20));
    };
    try {
      // Hidden metric create and data write stay quiet.
      const hidden = await create(p.id, { name: "Hidden", show_on_page: false });
      expect((await h.call(hidden.data, "POST", { data: { timestamp: now() - 10, value: 1 } })).status).toBe(201);
      await new Promise((r) => setTimeout(r, 100));
      expect(events).toHaveLength(0);

      // Turning show_on_page on notifies.
      expect((await h.call(hidden.path, "PATCH", { show_on_page: true })).status).toBe(200);
      await waitFor(1);
      expect(events[0]).toMatchObject({ page_id: p.id, id: hidden.metric.id, kind: "metric", op: "update", slug: p.slug });

      // Routine data stays quiet, so a metric pushed every few seconds does not keep emptying the cache.
      expect((await h.call(hidden.data, "POST", { data: { timestamp: now() - 5, value: 2 } })).status).toBe(201);
      await new Promise((r) => setTimeout(r, 100));
      expect(events).toHaveLength(1);

      // Turning show_on_page off notifies so the hidden chart leaves cached HTML immediately.
      expect((await h.call(hidden.path, "PATCH", { show_on_page: false })).status).toBe(200);
      await waitFor(2);
      expect(events[1]).toMatchObject({ page_id: p.id, id: hidden.metric.id, kind: "metric", op: "update", slug: p.slug });

      // Creating a visible metric directly and deleting it both notify.
      const visible = await create(p.id, { name: "Public", show_on_page: true });
      await waitFor(3);
      expect(events[2]).toMatchObject({ page_id: p.id, id: visible.metric.id, kind: "metric", op: "insert", slug: p.slug });

      expect((await h.call(visible.path, "DELETE")).status).toBe(204);
      await waitFor(4);
      expect(events[3]).toMatchObject({ page_id: p.id, id: visible.metric.id, kind: "metric", op: "delete", slug: p.slug });
      expect(clears).toBeGreaterThanOrEqual(4);
    } finally {
      stopSub();
      stopAny();
      await rt.stop();
    }
  });

  it("reverts populated metrics to migration 22 and can migrate forward again", async () => {
    const { data } = await create((await h.page()).id);
    expect((await h.call(data, "POST", { data: { timestamp: now(), value: 1 } })).status).toBe(201);
    await revert_migrations(h.db(), 22);
    try {
      const { rows } = await h.db().query("SELECT to_regclass('metrics') AS metrics, to_regclass('metric_points') AS points");
      expect(rows).toEqual([{ metrics: null, points: null }]);
    } finally {
      await run_migrations(h.db());
    }
    expect((await h.call(data)).status).toBe(404);
  });
});
