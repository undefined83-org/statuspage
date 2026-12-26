import { request } from 'node:https';
import { Webhook } from 'standardwebhooks';
import { isSlackReceiver, resolveWebhook } from '../../core/src/webhook.ts';

// A `whsec_` secret is Standard Webhooks key material (base64 after the prefix). Any other
// configured secret is used as its UTF-8 bytes, so receivers verify it as `whsec_` + base64(secret).
const WHSEC = /^whsec_[A-Za-z0-9+/]+={0,2}$/;
const hook = (secret: string) =>
  WHSEC.test(secret) ? new Webhook(secret) : new Webhook(Buffer.from(secret, 'utf8'), { format: 'raw' });

/**
 * Standard Webhooks `webhook-signature`: one `v1,<base64>` per key, separated by spaces, so a
 * receiver accepts either key while a rotation is in progress (current secret first).
 */
export function standardSignature(secrets: string[], id: string, timestamp: number, body: string): string {
  const at = new Date(timestamp * 1000);
  return secrets.map((secret) => hook(secret).sign(id, at, body)).join(' ');
}

export function webhookRequest(
  row: { id: string; kind: string; payload: Record<string, unknown> },
  secret: string,
  timestamp = Math.floor(Date.now() / 1000),
  destination?: URL,
  previousSecret?: string | null,
) {
  const slack = destination !== undefined && isSlackReceiver(destination);
  const body = slack ? slackBody(row) : JSON.stringify({
    id: row.id, event: row.kind, page: row.payload.page, incident: row.payload.incident,
  });
  const signedTimestamp = String(timestamp);
  const secrets = previousSecret ? [secret, previousSecret] : [secret];
  return {
    body,
    headers: {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
      // Standard Webhooks (status-page#78). webhook-id is the delivery id, the same on every retry.
      ...(slack ? {} : {
        'webhook-id': row.id,
        'webhook-timestamp': signedTimestamp,
        'webhook-signature': standardSignature(secrets, row.id, timestamp, body),
      }),
    },
  };
}

function slackBody(row: Parameters<typeof webhookRequest>[0]) {
  const page = row.payload.page as { name: string };
  const incident = row.payload.incident as {
    name: string; status: string; impact: string; incident_updates: { body: string }[];
  };
  const event = row.kind === 'incident_resolved' ? 'Incident resolved'
    : row.kind === 'incident_created' ? 'New incident' : 'Incident updated';
  const detail = incident.incident_updates[0]?.body?.trim();
  const lines = [
    page.name + ' · ' + event,
    incident.name,
    incident.status + ' · ' + incident.impact + ' impact',
    ...(detail ? [detail] : []),
  ];
  // Keep user input in plain text blocks, including mention-like strings.
  const blocks = lines.map((line) => {
    const chars = Array.from(line);
    const text = chars.length > 2900 ? chars.slice(0, 2899).join('') + '…' : line;
    return { type: 'section', text: { type: 'plain_text', text, emoji: false } };
  });
  return JSON.stringify({ text: event, blocks, unfurl_links: false, unfurl_media: false });
}

export async function sendWebhook(
  row: Parameters<typeof webhookRequest>[0],
  receiver: { url: string; signing_secret: string; previous_signing_secret?: string | null },
): Promise<string | null> {
  const signal = AbortSignal.timeout(5000);
  let target;
  try {
    target = await resolveWebhook(receiver.url, signal);
  } catch (error) {
    return (error as Error).message;
  }
  const { url, address, family } = target;
  const { headers, body } = webhookRequest(
    row, receiver.signing_secret, undefined, url, receiver.previous_signing_secret,
  );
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
