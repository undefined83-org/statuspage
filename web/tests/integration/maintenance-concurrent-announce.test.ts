import { beforeAll, describe, expect, it } from "vitest";
import { setTimeout as delay } from "node:timers/promises";
import { enabled, harness, scalar } from "./support";

// h.call invokes admin() directly: the HTTP hooks and IP buckets are bypassed.
describe("concurrent maintenance announcements, PostgreSQL 16", () => {
  beforeAll(() => {
    if (!enabled)
      throw new Error("STATUS_PAGE_TEST_DATABASE_URL must name a disposable PostgreSQL 16 cluster");
  });
  const h = harness();
  const window = {
    title: "Synthetic maintenance",
    body: "Synthetic announcement race",
    scheduled_start: "2030-01-01T10:00:00Z",
    scheduled_end: "2030-01-01T11:00:00Z",
    status: "scheduled",
  };
  type Change = "reactivation" | "schedule";
  type Options = { sequential?: boolean; gap?: number; recurring?: boolean };

  async function audience() {
    const page = await h.page();
    const subscriber = await scalar(
      h.db(),
      `INSERT INTO subscribers(page_id,email,state,verified_at)
       VALUES($1,'race@example.test','confirmed',now()) RETURNING id`,
      [page.id],
    ) as string;
    await h.db().query(
      "INSERT INTO subscriptions(page_id,subscriber_id,component_id) VALUES($1,$2,NULL)",
      [page.id, subscriber],
    );
    return { page: page.id, subscriber };
  }

  async function maintenance(page: string, change: Change, recurring = true) {
    // Fresh rows avoid creation announcements and all prior dedupe keys. A
    // completed series is the supported non-scheduled state for reactivation.
    return await scalar(
      h.db(),
      `INSERT INTO maintenances(page_id,title,body,status,scheduled_start,scheduled_end,rrule)
       VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [page, window.title, window.body,
        change === "reactivation" ? "completed" : "scheduled",
        change === "schedule" ? "2030-01-01T08:00:00Z" : window.scheduled_start,
        change === "schedule" ? "2030-01-01T09:00:00Z" : window.scheduled_end,
        recurring ? "FREQ=DAILY" : null],
    ) as string;
  }

  async function patch(id: string, changes: Partial<typeof window> = {}) {
    // Keep failed requests visible while allowing every requested round to run.
    // Zero denotes a thrown handler error, never a successful response.
    try {
      return (await h.call(`/api/v1/maintenances/${id}`, "PATCH", { ...window, ...changes })).status;
    } catch (error) {
      console.error("RACE: PATCH threw", error);
      return 0;
    }
  }

  async function queued(id: string, subscriber: string, kind = "maintenance_scheduled") {
    return Number(await scalar(
      h.db(),
      `SELECT count(*) FROM notification_outbox
       WHERE event_id=$1 AND subscriber_id=$2 AND kind=$3`,
      [id, subscriber, kind],
    ));
  }

  async function rounds(change: Change, total: number, options: Options = {}) {
    const target = await audience();
    const result = {
      doubled: 0,
      undoubled: 0,
      non200: 0,
      rateLimitedRounds: 0,
      rateLimitedResponses: 0,
      statuses: {} as Record<string, number>,
      unexpectedRows: [] as { round: number; rows: number }[],
      sequentialFailures: [] as { round: number; firstRows: number; secondAdded: number }[],
    };
    for (let round = 0; round < total; round++) {
      const id = await maintenance(target.page, change, options.recurring);
      let statuses: number[];
      let firstRows = 0;
      if (options.sequential) {
        const first = await patch(id);
        firstRows = await queued(id, target.subscriber);
        const second = await patch(id);
        statuses = [first, second];
      } else {
        statuses = await Promise.all([
          patch(id),
          (async () => {
            // With no gap option both PATCHes start immediately. For the gap
            // sweep, even 0ms deliberately uses a timer after starting PATCH 1.
            if (options.gap !== undefined) await delay(options.gap);
            return patch(id);
          })(),
        ]);
      }
      const rows = await queued(id, target.subscriber);
      for (const status of statuses)
        result.statuses[status] = (result.statuses[status] ?? 0) + 1;
      result.rateLimitedResponses += statuses.filter(s => s === 429).length;
      if (statuses.includes(429)) result.rateLimitedRounds++;
      if (statuses.some(s => s !== 200)) {
        result.non200++;
        continue; // Failed HTTP rounds must never be called undoubled.
      }
      if (rows > 1) result.doubled++;
      else if (rows === 1) result.undoubled++;
      if (rows !== 1) result.unexpectedRows.push({ round, rows });
      if (options.sequential && (firstRows !== 1 || rows - firstRows !== 0))
        result.sequentialFailures.push({ round, firstRows, secondAdded: rows - firstRows });
    }
    return result;
  }

  function report(label: string, total: number, result: Awaited<ReturnType<typeof rounds>>) {
    console.log(`RACE: ${label} ${result.doubled}/${total}`);
    console.log(`RACE: ${label} outcomes ${JSON.stringify(result)}`);
  }

  function exactlyOne(result: Awaited<ReturnType<typeof rounds>>, total: number) {
    expect.soft(result.non200, "non-200 rounds").toBe(0);
    expect.soft(result.rateLimitedResponses, "429 responses").toBe(0);
    expect.soft(result.doubled, "doubled rounds").toBe(0);
    expect.soft(result.unexpectedRows, "one row per subscriber per pair").toEqual([]);
    expect.soft(result.undoubled).toBe(total);
    expect.soft(result.sequentialFailures, "identical second PATCH must queue nothing").toEqual([]);
  }

  it.each<Change>(["reactivation", "schedule"])(
    "concurrent series %s announces once per pair over 60 fresh series",
    async change => {
      const result = await rounds(change, 60);
      report(change, 60, result);
      exactlyOne(result, 60);
    },
    120000,
  );

  it.each<Change>(["reactivation", "schedule"])(
    "sequential series %s queues nothing on the identical second PATCH over 60 rounds",
    async change => {
      const result = await rounds(change, 60, { sequential: true });
      report(`sequential ${change}`, 60, result);
      exactlyOne(result, 60);
    },
    120000,
  );

  it("one-off concurrent status change announces once over 40 rounds", async () => {
    const result = await rounds("reactivation", 40, { recurring: false });
    report("one-off", 40, result);
    exactlyOne(result, 40);
  }, 120000);

  it.each([0, 1, 2, 5, 10, 20, 50])("serializes reactivation with a %dms start gap", async gap => {
    const result = await rounds("reactivation", 40, { gap });
    report(`gap ${gap}ms`, 40, result);
    exactlyOne(result, 40);
  }, 120000);

  it("serializes reactivation across start gaps while updates are slow", async () => {
    await h.db().query(`
      CREATE FUNCTION test_d14_slow_update() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_sleep(0.02); RETURN NEW; END $$;
      CREATE TRIGGER test_d14_slow_update BEFORE UPDATE ON maintenances
      FOR EACH ROW EXECUTE FUNCTION test_d14_slow_update();
    `);
    try {
      for (const gap of [0, 5, 10, 20, 40, 80]) {
        const result = await rounds("reactivation", 20, { gap });
        report(`slow gap ${gap}ms`, 20, result);
        exactlyOne(result, 20);
      }
    } finally {
      await h.db().query(`
        DROP TRIGGER test_d14_slow_update ON maintenances;
        DROP FUNCTION test_d14_slow_update();
      `);
    }
  }, 120000);

  async function keys(id: string, kind: string) {
    return (await h.db().query(
      `SELECT event_key FROM notification_events
       WHERE event_id=$1 AND kind=$2 ORDER BY event_key`, [id, kind],
    )).rows.map(r => r.event_key as string);
  }

  it.each([false, true])("series end/end queues one completion, sequential=%s", async sequential => {
    const target = await audience();
    for (let round = 0; round < 40; round++) {
      const id = await maintenance(target.page, "schedule");
      expect(await patch(id)).toBe(200);
      const end = () => patch(id, { status: "completed" });
      const statuses = sequential ? [await end(), await end()] : await Promise.all([end(), end()]);
      expect(statuses).toEqual([200, 200]);
      expect(await queued(id, target.subscriber, "maintenance_completed")).toBe(1);
      // A later retry must stay quiet after the row has already changed.
      expect(await end()).toBe(200);
      expect(await queued(id, target.subscriber, "maintenance_completed")).toBe(1);
    }
  }, 120000);

  it("end, re-activate, concurrent end/end gives one completion per activation", async () => {
    const target = await audience();
    const id = await maintenance(target.page, "reactivation");
    for (let activation = 1; activation <= 2; activation++) {
      expect(await patch(id)).toBe(200);
      expect(await Promise.all([
        patch(id, { status: "completed" }), patch(id, { status: "completed" }),
      ])).toEqual([200, 200]);
      expect(await queued(id, target.subscriber, "maintenance_completed")).toBe(activation);
      expect(await patch(id, { status: "completed" })).toBe(200);
      expect(await queued(id, target.subscriber, "maintenance_completed")).toBe(activation);
    }
    expect(await keys(id, "maintenance_completed")).toEqual(await keys(id, "maintenance_scheduled"));
  });

  it("distinct concurrent schedule changes each announce and the final schedule supplies the end identity", async () => {
    const target = await audience();
    const id = await maintenance(target.page, "schedule");
    const moved = { scheduled_start: "2030-01-01T12:00:00Z", scheduled_end: "2030-01-01T13:00:00Z" };
    expect(await Promise.all([patch(id), patch(id, moved)])).toEqual([200, 200]);
    expect(await queued(id, target.subscriber)).toBe(2);
    const announcements = (await h.db().query(
      `SELECT event_key, payload->>'scheduled_start' AS start FROM notification_outbox
       WHERE event_id=$1 AND subscriber_id=$2 AND kind='maintenance_scheduled'`, [id, target.subscriber],
    )).rows;
    const row = (await h.db().query("SELECT scheduled_start,scheduled_end FROM maintenances WHERE id=$1", [id])).rows[0];
    const finalKey = announcements.find(a => Date.parse(a.start) === row.scheduled_start.getTime())!.event_key;
    expect(await patch(id, {
      status: "completed", scheduled_start: row.scheduled_start.toISOString(), scheduled_end: row.scheduled_end.toISOString(),
    })).toBe(200);
    expect(await keys(id, "maintenance_completed")).toEqual([finalKey]);
  });

  it("schedule notice then end uses the latest announcement identity", async () => {
    const target = await audience();
    const id = await maintenance(target.page, "reactivation");
    expect(await patch(id)).toBe(200);
    const first = (await keys(id, "maintenance_scheduled"))[0];
    const moved = { scheduled_start: "2030-01-01T12:00:00Z", scheduled_end: "2030-01-01T13:00:00Z" };
    expect(await patch(id, moved)).toBe(200);
    const latest = (await keys(id, "maintenance_scheduled")).find(key => key !== first)!;
    expect(latest).toMatch(new RegExp(`^${id}@[0-9]+$`));
    const end = { ...moved, status: "completed" };
    expect(await Promise.all([patch(id, end), patch(id, end)])).toEqual([200, 200]);
    expect(await keys(id, "maintenance_completed")).toEqual([latest]);
    expect(await queued(id, target.subscriber, "maintenance_completed")).toBe(1);
  });

  it.each([false, true])("legacy series can end and re-activate without migration, backfilled=%s", async backfilled => {
    const target = await audience();
    const id = await maintenance(target.page, "schedule");
    if (backfilled) await h.db().query(
      `INSERT INTO notification_events(page_id,kind,event_key,event_id)
       VALUES($1,'maintenance_scheduled',$2::text,$2::text::uuid)`, [target.page, id],
    );
    expect(await Promise.all([
      patch(id, { status: "completed" }), patch(id, { status: "completed" }),
    ])).toEqual([200, 200]);
    expect(await keys(id, "maintenance_completed")).toEqual([id]);
    expect(await queued(id, target.subscriber, "maintenance_completed")).toBe(1);
    expect(await patch(id)).toBe(200);
    expect(await patch(id, { status: "completed" })).toBe(200);
    expect(await queued(id, target.subscriber, "maintenance_completed")).toBe(2);
  });

  it("creation with no subscribers still records the identity used by its end", async () => {
    const page = await h.page();
    const response = await h.call(`/api/v1/pages/${page.id}/maintenances`, "POST", { ...window, rrule: "FREQ=DAILY" });
    expect(response.status).toBe(201);
    const { id } = await response.json();
    expect(await keys(id, "maintenance_scheduled")).toEqual([id]);
    expect(await patch(id, { status: "completed" })).toBe(200);
    expect(await keys(id, "maintenance_completed")).toEqual([id]);
    expect(await patch(id)).toBe(200);
    expect(await patch(id, { status: "completed" })).toBe(200);
    expect(await keys(id, "maintenance_completed")).toEqual(await keys(id, "maintenance_scheduled"));
    expect(Number(await scalar(h.db(), "SELECT count(*) FROM notification_outbox WHERE event_id=$1", [id]))).toBe(0);
  });

  it("one-off completions retain their original dedupe key across status cycles", async () => {
    const target = await audience();
    const id = await maintenance(target.page, "reactivation", false);
    for (let cycle = 0; cycle < 2; cycle++) {
      expect(await patch(id)).toBe(200);
      expect(await patch(id, { status: "completed" })).toBe(200);
    }
    expect(await queued(id, target.subscriber, "maintenance_completed")).toBe(1);
    expect(await keys(id, "maintenance_completed")).toEqual([id]);
  });

  it.each([false, true])("PATCH/DELETE share lock order and leave no pending mail, recurring=%s", async recurring => {
    await h.db().query(`
      CREATE FUNCTION test_d14_slow_update() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_sleep(0.02); RETURN NEW; END $$;
      CREATE TRIGGER test_d14_slow_update BEFORE UPDATE ON maintenances
      FOR EACH ROW EXECUTE FUNCTION test_d14_slow_update();
    `);
    try {
      const target = await audience();
      for (let round = 0; round < 20; round++) {
        const id = await maintenance(target.page, "reactivation", recurring);
        // Leave existing scheduled/completed outbox keys. A one-off reuses
        // these keys, which also exercises conflict with DELETE cancellation.
        expect(await patch(id)).toBe(200);
        expect(await patch(id, { status: "completed" })).toBe(200);
        const responses = await Promise.all([
          patch(id),
          (async () => {
            await delay(5);
            return (await h.call(`/api/v1/maintenances/${id}`, "DELETE")).status;
          })(),
        ]);
        expect([200, 404]).toContain(responses[0]);
        expect(responses[1]).toBe(204);
        expect(Number(await scalar(h.db(), "SELECT count(*) FROM maintenances WHERE id=$1", [id]))).toBe(0);
        expect(Number(await scalar(h.db(), `SELECT count(*) FROM notification_outbox
          WHERE event_id=$1 AND state IN ('pending','failed')`, [id]))).toBe(0);
      }
    } finally {
      await h.db().query(`
        DROP TRIGGER test_d14_slow_update ON maintenances;
        DROP FUNCTION test_d14_slow_update();
      `);
    }
  }, 120000);

  it("chooses microsecond announcement order even when transaction timestamps are reversed or tied", async () => {
    const target = await audience();
    const id = await maintenance(target.page, "schedule");
    for (const [suffix, at] of [
      [null, "2030-01-03"], ["900000000000000", "2030-01-03"],
      ["1000000000000000", "2030-01-02"], ["1000000000000001", "2030-01-02"],
    ]) await h.db().query(
      `INSERT INTO notification_events(page_id,kind,event_key,event_id,created_at)
       VALUES($1,'maintenance_scheduled',$2,$3,$4)`,
      [target.page, suffix === null ? id : `${id}@${suffix}`, id, at],
    );
    expect(await patch(id, { status: "completed" })).toBe(200);
    expect(await keys(id, "maintenance_completed")).toEqual([`${id}@1000000000000001`]);
  });
});
