import { createHmac } from 'node:crypto';
import { request } from 'node:https';
import { resolveWebhook } from '../../core/src/webhook.ts';

export function webhookRequest(
  row: { id: string; kind: string; payload: Record<string, unknown> },
  secret: string,
  timestamp = Math.floor(Date.now() / 1000),
) {
  const body = JSON.stringify({
    id: row.id, event: row.kind, page: row.payload.page, incident: row.payload.incident,
  });
  return {
    body,
    headers: {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
      'X-Status-Timestamp': String(timestamp),
      'X-Status-Signature': 'sha256=' + createHmac('sha256', secret).update(body).digest('hex'),
    },
  };
}

export async function sendWebhook(
  row: Parameters<typeof webhookRequest>[0],
  receiver: { url: string; signing_secret: string },
): Promise<string | null> {
  const signal = AbortSignal.timeout(5000);
  let target;
  try {
    target = await resolveWebhook(receiver.url, signal);
  } catch (error) {
    return (error as Error).message;
  }
  const { url, address, family } = target;
  const { headers, body } = webhookRequest(row, receiver.signing_secret);
  return new Promise((resolve) => {
    // Pin the checked DNS result while retaining the original Host and TLS identity.
    // A fresh connection and https.request's lack of redirect handling keep this pin per attempt.
    const req = request(url, {
      method: 'POST', headers, signal, agent: false, family,
      lookup: (_host, options, callback) =>
        options?.all ? callback(null, [{ address, family }]) : callback(null, address, family),
    }, (res) => {
      const status = res.statusCode ?? 0;
      resolve(status >= 200 && status < 300 ? null : `Webhook returned HTTP ${status}`);
      res.destroy();
    });
    req.on('error', () => resolve(signal.aborted ? 'Webhook timed out' : 'Webhook connection failed'));
    req.end(body);
  });
}
