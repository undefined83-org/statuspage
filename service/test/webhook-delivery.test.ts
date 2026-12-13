import { expect, it, vi } from 'vitest';
import { enqueueIncidentWebhook } from '../../core/src/webhook.ts';
import { sendWebhook } from '../src/webhook.ts';
import { harness, page } from './support.ts';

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
