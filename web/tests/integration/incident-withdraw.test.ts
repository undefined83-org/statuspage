import { describe, it, expect } from "vitest";
import { enabled, harness, scalar } from "./support";
// status-page#30: an incident that was never real comes off the page without
// being resolved or deleted.
const reporter = { agentId: "sre-agent", name: "SRE" };
const initial = {
  title: "Credential metadata",
  body: "Investigating.",
  deliver_notifications: true,
};
describe.skipIf(!enabled)("incident withdrawal (status-page#30)", () => {
  const h = harness();
  async function subscribed(page_id: string) {
    const s = (
      await h
        .db()
        .query(
          "INSERT INTO subscribers(page_id,email,state,verified_at) VALUES($1,'a@example.test','confirmed',now()) RETURNING id",
          [page_id],
        )
    ).rows[0].id;
    await h
      .db()
      .query(
        "INSERT INTO subscriptions(page_id,subscriber_id,component_id) VALUES($1,$2,NULL)",
        [page_id, s],
      );
  }
  async function opened() {
    const p = await h.page("example"),
      t = await h.token(p.id, "incident:write", reporter);
    await subscribed(p.id);
    const r = await h.nextao(
      p.id,
      t.token,
      "/incidents",
      "POST",
      initial,
      "create",
    );
    expect(r.status).toBe(201);
    return { p, t, id: (await r.json()).incident.id as string };
  }
  it("the reporter withdraws: off the page, status and timeline kept, audit recorded, queued mail cancelled, none sent", async () => {
    const { p, t, id } = await opened();
    expect((await h.view(p.slug)).active).toHaveLength(1);
    expect(
      Number(
        await scalar(
          h.db(),
          "SELECT count(*) FROM notification_outbox WHERE state='pending'",
        ),
      ),
    ).toBe(1);
    const r = await h.nextao(
      p.id,
      t.token,
      `/incidents/${id}/withdraw`,
      "POST",
      { reason: "Operator: not a real incident", reporter },
      "withdraw",
    );
    expect(r.status).toBe(200);
    const i = (await r.json()).incident;
    expect(i).toMatchObject({
      id,
      status: "investigating",
      resolved_at: null,
      withdrawn_reason: "Operator: not a real incident",
    });
    expect(Number.isFinite(Date.parse(i.withdrawn_at))).toBe(true);
    expect(i.updates).toHaveLength(1);
    const v = await h.view(p.slug);
    expect(v.active).toEqual([]);
    expect(v.past).toEqual([]);
    // The detail and the feed still answer, marked withdrawn.
    const detail = await (
      await h.nextao(p.id, t.token, `/incidents/${id}`)
    ).json();
    expect(detail.incident.withdrawn_at).toBe(i.withdrawn_at);
    const feed = await (await h.nextao(p.id, t.token)).json();
    expect(feed.incidents.map((x: any) => [x.id, x.withdrawn_at])).toEqual([
      [id, i.withdrawn_at],
    ]);
    const audit = (
      await h
        .db()
        .query(
          "SELECT actor,before,after FROM audit_log WHERE action='withdraw' AND entity_id=$1",
          [id],
        )
    ).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].actor).toBe(`token:${t.row.ident}`);
    expect(audit[0].after).toMatchObject({
      status: "investigating",
      reason: "Operator: not a real incident",
      cancelled_notifications: 1,
    });
    const outbox = (
      await h
        .db()
        .query("SELECT kind,state,cancelled_by FROM notification_outbox")
    ).rows;
    expect(outbox).toEqual([
      {
        kind: "incident_created",
        state: "cancelled",
        cancelled_by: "withdrawn",
      },
    ]);
    // Replaying the same key returns the same answer and changes nothing.
    const again = await h.nextao(
      p.id,
      t.token,
      `/incidents/${id}/withdraw`,
      "POST",
      { reason: "Operator: not a real incident", reporter },
      "withdraw",
    );
    expect(again.status).toBe(200);
    expect(again.headers.get("idempotency-replayed")).toBe("true");
    expect(
      Number(
        await scalar(
          h.db(),
          "SELECT count(*) FROM audit_log WHERE action='withdraw'",
        ),
      ),
    ).toBe(1);
  });
  it("a withdrawn incident takes no more updates and cannot be withdrawn twice", async () => {
    const { p, t, id } = await opened();
    await h.nextao(
      p.id,
      t.token,
      `/incidents/${id}/withdraw`,
      "POST",
      { reason: "not real" },
      "w1",
    );
    const twice = await h.nextao(
      p.id,
      t.token,
      `/incidents/${id}/withdraw`,
      "POST",
      { reason: "not real" },
      "w2",
    );
    expect(twice.status).toBe(409);
    expect((await twice.json()).error).toMatchObject({
      code: "incident_withdrawn",
      retryable: false,
    });
    const update = await h.nextao(
      p.id,
      t.token,
      `/incidents/${id}/updates`,
      "POST",
      { status: "resolved", body: "done", deliver_notifications: true },
      "u1",
    );
    expect(update.status).toBe(409);
    expect((await update.json()).error.code).toBe("incident_withdrawn");
    const admin = await h.call(`/api/v1/incidents/${id}/updates`, "POST", {
      status: "resolved",
      body: "done",
    });
    expect(admin.status).toBe(409);
    expect(
      await scalar(h.db(), "SELECT status FROM incidents WHERE id=$1", [id]),
    ).toBe("investigating");
  });
  it("only the reporting agent may withdraw; readers, other agents and bad reasons are refused", async () => {
    const { p, id } = await opened();
    const other = await h.token(p.id, "incident:write", {
        agentId: "someone-else",
        name: "Other",
      }),
      anonymous = await h.token(p.id, "incident:write"),
      reader = await h.token(p.id, "read");
    for (const [token, status, code] of [
      [other.token, 403, "not_reporter"],
      [anonymous.token, 403, "not_reporter"],
      [reader.token, 403, "insufficient_scope"],
    ] as const) {
      const r = await h.nextao(
        p.id,
        token,
        `/incidents/${id}/withdraw`,
        "POST",
        { reason: "not real" },
        "k-" + code,
      );
      expect(r.status).toBe(status);
      expect((await r.json()).error.code).toBe(code);
    }
    const { t } = { t: await h.token(p.id, "incident:write", reporter) };
    for (const payload of [{}, { reason: "  " }, { reason: "x", extra: 1 }]) {
      const r = await h.nextao(
        p.id,
        t.token,
        `/incidents/${id}/withdraw`,
        "POST",
        payload,
        "bad",
      );
      expect(r.status).toBe(400);
    }
    const missing = await h.nextao(
      p.id,
      t.token,
      `/incidents/00000000-0000-4000-8000-000000000000/withdraw`,
      "POST",
      { reason: "not real" },
      "missing",
    );
    expect(missing.status).toBe(404);
    expect(
      await scalar(h.db(), "SELECT withdrawn_at FROM incidents WHERE id=$1", [
        id,
      ]),
    ).toBeNull();
  });
  it("an admin withdraws any incident, recorded under the admin's actor", async () => {
    const p = await h.page("example"),
      created = await h.call(`/api/v1/pages/${p.id}/incidents`, "POST", {
        title: "Not real",
        body: "Investigating.",
      });
    expect(created.status).toBe(201);
    const id = (await created.json()).id;
    expect(
      (await h.call(`/api/v1/incidents/${id}/withdraw`, "POST", {})).status,
    ).toBe(422);
    const r = await h.call(`/api/v1/incidents/${id}/withdraw`, "POST", {
      reason: "Operator correction",
    });
    expect(r.status).toBe(200);
    expect((await h.view(p.slug)).active).toEqual([]);
    const audit = (
      await h
        .db()
        .query(
          "SELECT actor FROM audit_log WHERE action='withdraw' AND entity_id=$1",
          [id],
        )
    ).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].actor).toBe("token:service");
    expect(
      (
        await h.call(`/api/v1/incidents/${id}/withdraw`, "POST", {
          reason: "again",
        })
      ).status,
    ).toBe(409);
  });
});
