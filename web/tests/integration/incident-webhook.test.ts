import { describe, expect, it } from "vitest";
import { tx } from "@status-page/core/db";
import { admin } from "../../src/lib/server/admin";
import { enabled, harness } from "./support";

const config = { url: "https://1.1.1.1/receiver", signing_secret: "test-signing-secret" };
const initial = { title: "API outage", body: "Investigating." };

describe.skipIf(!enabled)("incident webhooks — PostgreSQL 16", () => {
  const h = harness();
  const endpoint = (id: string) => `/api/v1/pages/${id}`;
  const notifications = async (page: string) =>
    (await (await h.call(`${endpoint(page)}/notifications`)).json()).rows;

  it("configures one receiver through the admin gate without exposing the secret", async () => {
    const p = await h.page();
    const path = `${endpoint(p.id)}/webhook`;
    expect((await h.call(path, "PUT", config, {})).status).toBe(401);
    expect((await h.call(path)).status).toBe(404);
    expect((await h.call(path, "PUT", { ...config, url: "https://127.0.0.1" })).status).toBe(400);

    const set = await h.call(path, "PUT", config);
    expect(set.status).toBe(200);
    const expected = { url: config.url, secret_set: true };
    expect(await set.json()).toEqual(expected);
    expect(await (await h.call(path)).json()).toEqual(expected);
    const replacement = { url: "https://8.8.8.8/hook", signing_secret: "replacement-signing-secret" };
    expect((await h.call(path, "PUT", replacement)).status).toBe(200);
    expect(await (await h.call(path)).json()).toEqual({ url: replacement.url, secret_set: true });
    expect((await h.call(path, "DELETE")).status).toBe(204);
    expect((await h.call(path)).status).toBe(404);
    const audits = (await h.db().query("SELECT * FROM audit_log WHERE page_id=$1", [p.id])).rows;
    expect(audits).toHaveLength(3);
    expect(JSON.stringify(audits)).not.toMatch(/test-signing-secret|replacement-signing-secret/);
  });

  it("takes a chat address without a secret, and hides it on readback", async () => {
    const p = await h.page();
    const path = `${endpoint(p.id)}/webhook`;
    const { signing_secret: _, ...unsigned } = config;
    expect((await h.call(path, "PUT", unsigned)).status).toBe(422);
    const set = await h.call(path, "PUT", { url: "https://discord.com/api/webhooks/1/example" });
    expect([set.status, await set.json()]).toEqual(
      [200, { url: "https://discord.com/api/webhooks/[redacted]", secret_set: true }]);
    expect((await h.call(path, "PUT", { url: "https://api.telegram.org/bot1:example/sendMessage" })).status).toBe(400);
  });

  it("keeps the previous secret signing for 24 hours when only the secret changes", async () => {
    const p = await h.page();
    const path = `${endpoint(p.id)}/webhook`;
    const row = async () => (await h.db().query(
      `SELECT signing_secret, previous_signing_secret,
         previous_secret_until BETWEEN now() + interval '23 hours' AND now() + interval '25 hours' AS day
       FROM incident_webhooks WHERE page_id=$1`, [p.id])).rows[0];
    expect((await h.call(path, "PUT", config)).status).toBe(200);
    expect(await row()).toEqual({ signing_secret: config.signing_secret, previous_signing_secret: null, day: null });
    const rotated = { ...config, signing_secret: "rotated-signing-secret" };
    expect((await h.call(path, "PUT", rotated)).status).toBe(200);
    expect(await row()).toEqual({
      signing_secret: rotated.signing_secret, previous_signing_secret: config.signing_secret, day: true,
    });
    // Repeating the same PUT keeps the rotation window; a new URL ends it.
    expect((await h.call(path, "PUT", rotated)).status).toBe(200);
    expect(await row()).toMatchObject({ previous_signing_secret: config.signing_secret, day: true });
    expect((await h.call(path, "PUT", { ...rotated, url: "https://8.8.8.8/hook" })).status).toBe(200);
    expect(await row()).toMatchObject({ previous_signing_secret: null, day: null });
    expect(JSON.stringify(await (await h.call(path)).json())).not.toMatch(/signing-secret/);
  });

  it("snapshots create, update and resolution independently of mail and idempotent replays", async () => {
    const p = await h.page(), other = await h.page();
    expect((await h.call(`${endpoint(p.id)}/webhook`, "PUT", config)).status).toBe(200);
    const created = await h.call(`${endpoint(p.id)}/incidents`, "POST", initial);
    expect(created.status).toBe(201);
    const { id } = await created.json();
    const t = await h.token(p.id);
    const update = `/incidents/${id}/updates`;
    const resolution = { status: "resolved", body: "Recovered." };
    expect((await h.nextao(p.id, t.token, update, "POST", { status: "monitoring", body: "Watching." }, "update")).status).toBe(201);
    expect((await h.nextao(p.id, t.token, update, "POST", resolution, "resolve")).status).toBe(201);
    expect((await h.nextao(p.id, t.token, update, "POST", resolution, "resolve")).headers.get("idempotency-replayed")).toBe("true");
    expect((await h.call(`${endpoint(other.id)}/incidents`, "POST", initial)).status).toBe(201);
    expect(await notifications(other.id)).toEqual([]);
    expect(await notifications(p.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ channel: "webhook", kind: "incident_resolved", subscriber_id: null }),
    ]));
    const { rows } = await h.db().query("SELECT kind, payload FROM notification_outbox WHERE page_id=$1 ORDER BY created_at", [p.id]);
    expect(rows.map(r => r.kind)).toEqual(["incident_created", "incident_updated", "incident_resolved"]);
    expect(rows[2].payload).toMatchObject({
      page: { id: p.id, slug: p.slug },
      incident: { id, name: initial.title, status: "resolved", resolved_at: expect.any(String),
        incident_updates: [{ status: "resolved", body: resolution.body }] },
    });
    expect(rows[0].payload.incident.status).toBe("investigating");
  });

  it("rolls back the incident and its delivery together", async () => {
    const p = await h.page();
    expect((await h.call(`${endpoint(p.id)}/webhook`, "PUT", config)).status).toBe(200);
    const rollback = new Error("force rollback");
    await expect(tx(h.db(), async (c) => {
      const response = await admin(c, new Request(`https://status.example${endpoint(p.id)}/incidents`, {
        method: "POST",
        headers: { authorization: "Bearer test-admin-token-secret", "content-type": "application/json" },
        body: JSON.stringify(initial),
      }));
      expect(response?.status).toBe(201);
      expect((await c.query("SELECT id FROM notification_outbox")).rowCount).toBe(1);
      expect(await notifications(p.id)).toEqual([]);
      throw rollback;
    })).rejects.toBe(rollback);
    expect(await notifications(p.id)).toEqual([]);
    expect((await h.db().query("SELECT id FROM incidents WHERE page_id=$1", [p.id])).rowCount).toBe(0);
  });
});
