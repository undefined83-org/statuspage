import { expect, it, vi } from 'vitest';
import { enqueueIncidentWebhook } from '../../core/src/webhook.ts';
import { Dispatcher } from '../src/dispatch.ts';
import { sendWebhook } from '../src/webhook.ts';
import { confirmed, event, harness, page } from './support.ts';

vi.mock('../src/webhook.ts', () => ({ sendWebhook: vi.fn() }));

it('retries the same webhook delivery ID and records the final failure', async () => {
  const h = await harness(2);
  try {
    const p = await page(h.db);
    await h.db.query(
      "INSERT INTO incident_webhooks(page_id,url,signing_secret) VALUES($1,'https://receiver.example/','test-key')",
      [p.id],
    );
    const incident = (await h.db.query(
      "INSERT INTO incidents(page_id,title) VALUES($1,'Investigating') RETURNING id", [p.id],
    )).rows[0];
    await enqueueIncidentWebhook(h.db, p.id, incident.id, 'incident_created', null);
    const send = vi.mocked(sendWebhook);
    send.mockResolvedValueOnce('Webhook returned HTTP 503').mockResolvedValueOnce('Webhook timed out');

    expect(await h.worker.runOnce()).toMatchObject({ claimed: 1, retried: 1 });
    expect(await h.worker.runOnce()).toMatchObject({ claimed: 1, failed: 1 });
    expect(await h.worker.runOnce()).toMatchObject({ claimed: 0 });
    const { rows } = await h.db.query('SELECT id,state,last_error,attempts FROM notification_outbox');
    expect(rows).toEqual([{
      id: expect.any(String), state: 'failed', last_error: 'Webhook timed out', attempts: 2,
    }]);
    expect(send.mock.calls.map(([row]) => row.id)).toEqual([rows[0].id, rows[0].id]);
    expect(send.mock.calls[1][0].payload).toEqual(send.mock.calls[0][0].payload);
  } finally {
    await h.close();
  }
});

it('delivers incident webhooks with mail disabled and leaves mail rows pending', async () => {
  const h = await harness(2);
  try {
    const p = await page(h.db);
    await confirmed(h, p, 'reader@example.test');
    await h.db.query(
      "INSERT INTO incident_webhooks(page_id,url,signing_secret) VALUES($1,'https://receiver.example/','test-key')",
      [p.id],
    );
    const incident = (await h.db.query(
      "INSERT INTO incidents(page_id,title) VALUES($1,'Investigating') RETURNING id", [p.id],
    )).rows[0];
    await enqueueIncidentWebhook(h.db, p.id, incident.id, 'incident_created', null);
    await event(h, p);
    const send = vi.mocked(sendWebhook);
    send.mockReset().mockResolvedValueOnce(null);

    const webhooksOnly = new Dispatcher(h.db, null);
    expect(webhooksOnly.mail).toBeNull();
    expect(await webhooksOnly.runOnce()).toMatchObject({ claimed: 1, sent: 1 });
    expect(await webhooksOnly.runOnce()).toMatchObject({ claimed: 0 });
    expect(send).toHaveBeenCalledTimes(1);
    const { rows } = await h.db.query(
      'SELECT webhook_id IS NOT NULL AS webhook, state, attempts FROM notification_outbox WHERE kind <> $1 ORDER BY 1',
      ['verify'],
    );
    expect(rows).toEqual([
      { webhook: false, state: 'pending', attempts: 0 },
      { webhook: true, state: 'sent', attempts: 1 },
    ]);
  } finally {
    await h.close();
  }
});

it('passes the previous secret to the sender only until its rotation window ends', async () => {
  const h = await harness(2);
  try {
    const p = await page(h.db);
    await h.db.query(
      `INSERT INTO incident_webhooks(page_id,url,signing_secret,previous_signing_secret,previous_secret_until)
       VALUES($1,'https://receiver.example/','new-key','old-key',now() + interval '1 hour')`,
      [p.id],
    );
    const incident = (await h.db.query(
      "INSERT INTO incidents(page_id,title) VALUES($1,'Investigating') RETURNING id", [p.id],
    )).rows[0];
    const send = vi.mocked(sendWebhook);
    send.mockReset().mockResolvedValue(null);
    await enqueueIncidentWebhook(h.db, p.id, incident.id, 'incident_created', null);
    expect(await h.worker.runOnce()).toMatchObject({ sent: 1 });
    expect(send.mock.calls[0][1]).toMatchObject({ signing_secret: 'new-key', previous_signing_secret: 'old-key' });
    await h.db.query("UPDATE incident_webhooks SET previous_secret_until=now() - interval '1 second'");
    await enqueueIncidentWebhook(h.db, p.id, incident.id, 'incident_updated', null);
    expect(await h.worker.runOnce()).toMatchObject({ sent: 1 });
    expect(send.mock.calls[1][1]).toMatchObject({ signing_secret: 'new-key', previous_signing_secret: null });
  } finally {
    await h.close();
  }
});
