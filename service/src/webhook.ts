import { request } from 'node:https';
import { Webhook } from 'standardwebhooks';
import { chatReceiver, resolveWebhook } from '../../core/src/webhook.ts';

// A `whsec_` secret is Standard Webhooks key material (base64 after the prefix). Any other
// configured secret is used as its UTF-8 bytes, so receivers verify it as `whsec_` + base64(secret).
const WHSEC = /^whsec_[A-Za-z0-9+/]+={0,2}$/;
const hook = (secret: string) => {
  if (WHSEC.test(secret)) {
    try {
      return new Webhook(secret);
    } catch {
      return new Webhook(Buffer.from(secret, 'utf8'), { format: 'raw' });
    }
  }
  return new Webhook(Buffer.from(secret, 'utf8'), { format: 'raw' });
};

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
  const chat = destination ? chatReceiver(destination) : null;
  const body = JSON.stringify(destination && chat ? chatBody(chat, row, destination) : {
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
      ...(chat ? {} : {
        'webhook-id': row.id,
        'webhook-timestamp': signedTimestamp,
        'webhook-signature': standardSignature(secrets, row.id, timestamp, body),
      }),
    },
  };
}

/** At most `max` characters, never half a surrogate pair. */
const clip = (text: string, max: number) => {
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : text;
};

function chatBody(chat: 'slack' | 'discord' | 'telegram', row: Parameters<typeof webhookRequest>[0], url: URL) {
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
  // User input stays plain text in every service, and a mention in it calls nobody.
  if (chat === 'slack') {
    const blocks = lines.map((line) =>
      ({ type: 'section', text: { type: 'plain_text', text: clip(line, 2900), emoji: false } }));
    return { text: event, blocks, unfurl_links: false, unfurl_media: false };
  }
  // Both limits count UTF-16 units: Discord takes 2000, Telegram 4096. Half as many characters always fit.
  if (chat === 'discord') {
    const content = lines.join('\n').replace(/[\\*_~`|>#[\]<]/g, '\\$&');
    return { content: clip(content, 1000), allowed_mentions: { parse: [] }, flags: 4 /* no link previews */ };
  }
  return {
    ...Object.fromEntries(url.searchParams),
    text: clip(lines.join('\n'), 2000),
    link_preview_options: { is_disabled: true },
  };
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
  // The chat id is in the body.
  if (chatReceiver(url) === 'telegram') url.search = '';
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
