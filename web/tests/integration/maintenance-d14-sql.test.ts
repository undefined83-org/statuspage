import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { beforeAll, describe, expect, it } from "vitest";
import { enabled, harness, scalar } from "./support";

describe("D14 aggregate SQL, PostgreSQL 16 synthetic fixtures", () => {
  beforeAll(() => {
    if (!enabled)
      throw new Error("STATUS_PAGE_TEST_DATABASE_URL must name a disposable PostgreSQL 16 cluster");
  });
  const h = harness();

  async function subscriber(page: string, state = "confirmed") {
    return await scalar(h.db(), `
      INSERT INTO subscribers(page_id,email,state,verified_at)
      VALUES($1,$2,$3,CASE WHEN $3='confirmed' THEN now() ELSE NULL END) RETURNING id`,
      [page, `${randomUUID()}@example.test`, state]) as string;
  }

  async function maintenance(page: string, rrule: string | null = "FREQ=DAILY", status = "scheduled") {
    return await scalar(h.db(), `
      INSERT INTO maintenances(page_id,title,status,scheduled_start,scheduled_end,rrule)
      VALUES($1,'Synthetic SQL fixture',$2,'2030-01-01T10:00:00Z','2030-01-01T11:00:00Z',$3)
      RETURNING id`, [page, status, rrule]) as string;
  }

  async function outbox(page: string, sub: string, event: string, at: string,
    state = "pending", kind = "maintenance_scheduled") {
    await h.db().query(`
      INSERT INTO notification_outbox(page_id,subscriber_id,event_id,event_key,kind,state,created_at)
      VALUES($1,$2,$3,$4,$5,$6,$7)`, [page, sub, event, randomUUID(), kind, state, at]);
  }

  async function readOnly(file: string) {
    const sql = await readFile(new URL(`./sql/${file}`, import.meta.url), "utf8");
    const client = await h.db().connect();
    try {
      await client.query("BEGIN");
      await client.query("SET TRANSACTION READ ONLY");
      await client.query("SET LOCAL statement_timeout='3s'");
      // The query must use UTC months even if the connection does not.
      await client.query("SET LOCAL TIME ZONE 'Pacific/Honolulu'");
      expect((await client.query(`SELECT current_setting('transaction_read_only') AS read_only,
        current_setting('statement_timeout') AS timeout`)).rows)
        .toEqual([{ read_only: "on", timeout: "3s" }]);
      return (await client.query(sql)).rows;
    } finally {
      try { await client.query("ROLLBACK"); } finally { client.release(); }
    }
  }

  it("outbox doubles exclude hourly repeats, other subscribers, other kinds and the 5s boundary", async () => {
    const p = await h.page();
    const a = await subscriber(p.id), b = await subscriber(p.id);
    const m = await maintenance(p.id), n = await maintenance(p.id), repeat = await maintenance(p.id);
    await outbox(p.id, a, m, "2030-01-10T12:00:00Z", "sent");
    await outbox(p.id, a, m, "2030-01-10T12:00:00.100Z", "sent");
    // Near both rows, but a different subscriber has received only one notice.
    await outbox(p.id, b, m, "2030-01-10T12:00:00.050Z", "sent");
    await outbox(p.id, a, n, "2030-01-11T12:00:00Z", "sent");
    await outbox(p.id, a, n, "2030-01-11T12:00:00.100Z", "sent");
    await outbox(p.id, b, n, "2030-01-11T13:00:00Z", "sent");
    await outbox(p.id, b, n, "2030-01-11T13:00:00.100Z", "sent");
    // A legitimate announcement repeated an hour later is not a double.
    await outbox(p.id, a, repeat, "2030-01-12T12:00:00Z");
    await outbox(p.id, a, repeat, "2030-01-12T13:00:00Z");
    await outbox(p.id, a, repeat, "2030-01-13T12:00:00Z");
    await outbox(p.id, a, repeat, "2030-01-13T12:00:05Z");
    // A pair whose delivery states differ still counts, under a mixed label.
    await outbox(p.id, a, m, "2030-01-14T12:00:00Z", "sent");
    await outbox(p.id, a, m, "2030-01-14T12:00:00.100Z", "pending");
    // UTC month attribution follows the earlier row, including across months.
    await outbox(p.id, a, m, "2030-01-31T23:59:59.950Z");
    await outbox(p.id, a, m, "2030-02-01T00:00:00.050Z");
    // Three nearby notifications yield three unordered pairs, not two.
    for (const at of ["00.000", "00.100", "00.200"])
      await outbox(p.id, a, n, `2030-02-10T12:00:${at}Z`);
    await outbox(p.id, a, n, "2030-02-10T12:00:00.050Z", "pending", "maintenance_started");
    // Equal timestamps still form exactly one unordered pair.
    await outbox(p.id, a, repeat, "2030-03-01T00:00:00Z");
    await outbox(p.id, a, repeat, "2030-03-01T00:00:00Z");

    expect(await readOnly("d14-outbox-doubles.sql")).toEqual([
      { month: "2030-01", state: "pending", doubled_pairs: "1", distinct_subscribers: "1", distinct_maintenances: "1" },
      { month: "2030-01", state: "pending/sent", doubled_pairs: "1", distinct_subscribers: "1", distinct_maintenances: "1" },
      { month: "2030-01", state: "sent", doubled_pairs: "3", distinct_subscribers: "2", distinct_maintenances: "2" },
      { month: "2030-02", state: "pending", doubled_pairs: "3", distinct_subscribers: "1", distinct_maintenances: "1" },
      { month: "2030-03", state: "pending", doubled_pairs: "1", distinct_subscribers: "1", distinct_maintenances: "1" },
    ]);
  });

  it("production shape returns only aggregate counts and counts each subscribed confirmed person once", async () => {
    const p = await h.page(), foreign = await h.page();
    const a = await subscriber(p.id), b = await subscriber(p.id);
    await subscriber(p.id); // Confirmed, with no subscription.
    const pending = await subscriber(p.id, "pending");
    const unsubscribed = await subscriber(p.id, "unsubscribed");
    const foreignSubscriber = await subscriber(foreign.id);
    const component = await h.component(p.id);
    for (const [page, sub, c] of [
      [p.id, a, null], [p.id, a, component], [p.id, b, null],
      [p.id, pending, null], [p.id, unsubscribed, null], [foreign.id, foreignSubscriber, null],
    ]) await h.db().query("INSERT INTO subscriptions(page_id,subscriber_id,component_id) VALUES($1,$2,$3)", [page, sub, c]);
    const m = await maintenance(p.id);
    await maintenance(p.id);
    await maintenance(p.id, "FREQ=DAILY", "completed");
    await maintenance(p.id, null, "scheduled");
    await maintenance(p.id, null, "completed");
    for (const [state, kind] of [
      ["pending", "maintenance_scheduled"], ["pending", "maintenance_scheduled"],
      ["pending", "verify"], ["sent", "maintenance_scheduled"],
      ["failed", "maintenance_scheduled"], ["sending", "maintenance_started"],
      ["cancelled", "maintenance_completed"],
    ]) await outbox(p.id, a, m, "2030-01-01T00:00:00Z", state, kind);

    expect(await readOnly("d14-production-shape.sql")).toEqual([
      { measure: "confirmed_with_subscription", state: null, kind: null, status: null, count: "3" },
      { measure: "outbox", state: "cancelled", kind: "maintenance_completed", status: null, count: "1" },
      { measure: "outbox", state: "failed", kind: "maintenance_scheduled", status: null, count: "1" },
      { measure: "outbox", state: "pending", kind: "maintenance_scheduled", status: null, count: "2" },
      { measure: "outbox", state: "pending", kind: "verify", status: null, count: "1" },
      { measure: "outbox", state: "sending", kind: "maintenance_started", status: null, count: "1" },
      { measure: "outbox", state: "sent", kind: "maintenance_scheduled", status: null, count: "1" },
      { measure: "recurring_series", state: null, kind: null, status: "completed", count: "1" },
      { measure: "recurring_series", state: null, kind: null, status: "scheduled", count: "2" },
      { measure: "subscribers", state: "confirmed", kind: null, status: null, count: "4" },
      { measure: "subscribers", state: "pending", kind: null, status: null, count: "1" },
      { measure: "subscribers", state: "unsubscribed", kind: null, status: null, count: "1" },
    ]);
  });

  it.each([
    ["reactivation", false], ["schedule", false],
    ["reactivation", true], ["schedule", true],
  ] as const)("fixed %s announcements leave no doubled pairs, sequential=%s", async (change, sequential) => {
    const p = await h.page();
    const sub = await subscriber(p.id);
    await h.db().query("INSERT INTO subscriptions(page_id,subscriber_id,component_id) VALUES($1,$2,NULL)", [p.id, sub]);
    const id = await maintenance(p.id, "FREQ=DAILY", change === "reactivation" ? "completed" : "scheduled");
    const patch = () => h.call(`/api/v1/maintenances/${id}`, "PATCH", {
      title: "Synthetic SQL fixture", status: "scheduled",
      scheduled_start: "2030-01-01T12:00:00Z", scheduled_end: "2030-01-01T13:00:00Z",
    });
    const responses = sequential ? [await patch(), await patch()] : await Promise.all([patch(), patch()]);
    expect(responses.map(r => r.status)).toEqual([200, 200]);
    expect(Number(await scalar(h.db(), `SELECT count(*) FROM notification_outbox
      WHERE event_id=$1 AND subscriber_id=$2 AND kind='maintenance_scheduled'`, [id, sub]))).toBe(1);
    expect(await readOnly("d14-outbox-doubles.sql")).toEqual([]);
    // Both accepted edits remain audited even though they queue only one notice.
    const audit = await readOnly("d14-audit-overlap.sql");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ total_updates: "2", distinct_actors: "1" });
  });

  it("audit overlap counts 100ms pairs, excludes hourly repeats and reports monthly updates and actor counts", async () => {
    const p = await h.page();
    const a = await maintenance(p.id), b = await maintenance(p.id), c = await maintenance(p.id);
    async function audit(entity: string, actor: string, at: string, action = "update", entityType = "maintenance") {
      await h.db().query(`INSERT INTO audit_log(page_id,actor,action,entity_type,entity_id,created_at)
        VALUES($1,$2,$3,$4,$5,$6)`, [p.id, actor, action, entityType, entity, at]);
    }
    await audit(a, "test:actor-a", "2030-01-10T12:00:00Z");
    await audit(a, "test:actor-b", "2030-01-10T12:00:00.100Z");
    await audit(b, "test:actor-a", "2030-01-11T12:00:00Z");
    await audit(b, "test:actor-a", "2030-01-11T13:00:00Z");
    await audit(a, "test:ignored", "2030-01-10T12:00:00.050Z", "create");
    await audit(a, "test:ignored", "2030-01-10T12:00:00.050Z", "update", "incident");
    // Different maintenance at the same instant is not a pair.
    await audit(c, "test:actor-c", "2030-01-10T12:00:00.050Z");
    // Monthly totals must remain visible even when there are no close pairs.
    await audit(a, "test:actor-a", "2030-02-10T12:00:00Z");
    await audit(a, "test:actor-b", "2030-02-10T13:00:00Z");
    // Exactly one second is excluded.
    await audit(b, "test:actor-a", "2030-02-11T12:00:00Z");
    await audit(b, "test:actor-a", "2030-02-11T12:00:01Z");
    // Month boundaries and equal timestamps follow the same pair rules.
    await audit(c, "test:actor-a", "2030-03-31T23:59:59.950Z");
    await audit(c, "test:actor-b", "2030-04-01T00:00:00.050Z");
    await audit(a, "test:actor-a", "2030-04-02T12:00:00Z");
    await audit(a, "test:actor-a", "2030-04-02T12:00:00Z");

    expect(await readOnly("d14-audit-overlap.sql")).toEqual([
      { month: "2030-01", update_pairs: "1", total_updates: "5", distinct_actors: "3" },
      { month: "2030-02", update_pairs: "0", total_updates: "4", distinct_actors: "2" },
      { month: "2030-03", update_pairs: "1", total_updates: "1", distinct_actors: "1" },
      { month: "2030-04", update_pairs: "1", total_updates: "3", distinct_actors: "2" },
    ]);
  });
});
