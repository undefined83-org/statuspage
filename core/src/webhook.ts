import { lookup } from 'node:dns/promises';
import { addAbortListener } from 'node:events';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import type { Queryable } from './db.ts';

// Public means ipaddr.js's 'unicast' (it knows the IANA special-purpose registry).
// It also calls unlisted space 'unicast', such as IPv4-compatible ::7f00:1 or
// 4000::1, so IPv6 must be in 2000::/3 too. IPv4-mapped IPv6 is refused outright.
const GLOBAL_V6 = ipaddr.parseCIDR('2000::/3');
export function isPublicIp(address: string): boolean {
  try {
    const ip = ipaddr.parse(address.trim().replace(/^\[|\]$/g, ''));
    if (ip.kind() === 'ipv4') return ip.range() === 'unicast';
    return ip.match(GLOBAL_V6) && ip.range() === 'unicast';
  } catch {
    return false;
  }
}

export async function resolveWebhook(raw: string, signal = AbortSignal.timeout(5000)) {
  const url = URL.parse(raw);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.hash)
    throw new Error('Webhook URL must use HTTPS without credentials or a fragment');
  if (chatReceiver(url) === 'telegram' && !url.searchParams.get('chat_id'))
    throw new Error('Telegram URL must end with ?chat_id= and the id of the chat');

  const host = url.hostname.replace(/^\[|\]$/g, '');
  const family = isIP(host);
  let addresses = [{ address: host, family }];
  if (!family) {
    signal.throwIfAborted();
    let listener: ReturnType<typeof addAbortListener> | undefined;
    const aborted = new Promise<never>((_, reject) => {
      listener = addAbortListener(signal, () => reject(signal.reason));
    });
    try {
      addresses = await Promise.race([lookup(host, { all: true }), aborted]);
    } catch {
      throw new Error('Webhook DNS lookup failed or timed out');
    } finally {
      listener?.[Symbol.dispose]();
    }
  }
  if (!addresses.length || addresses.some(({ address }) => !isPublicIp(address)))
    throw new Error('Webhook hostname must resolve only to public addresses');

  return { url, ...addresses[0] };
}

type IncidentEvent = 'incident_created' | 'incident_updated' | 'incident_resolved';

export async function enqueueIncidentWebhook(
  db: Queryable,
  pageId: string,
  incidentId: string,
  kind: IncidentEvent,
  updateId: string | null,
) {
  await db.query(
    `INSERT INTO notification_outbox(page_id,channel,webhook_id,kind,event_key,event_id,payload)
     SELECT p.id,'webhook',w.id,$3,coalesce($4,gen_random_uuid())::text,i.id,jsonb_build_object(
       'page',jsonb_build_object('id',p.id,'name',p.name,'slug',p.slug),
       'incident',jsonb_build_object(
         'id',i.id,'organization_id',p.id,'name',i.title,'status',i.status,'impact',i.impact,
         'created_at',i.created_at,'updated_at',i.updated_at,'resolved_at',i.resolved_at,
         'component_ids',ARRAY(SELECT component_id FROM incident_components
                                WHERE page_id=p.id AND incident_id=i.id ORDER BY component_id),
         'incident_updates',CASE WHEN u.id IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(
           jsonb_build_object('id',u.id,'incident_id',i.id,'status',u.status,
                              'body',u.body,'created_at',u.created_at)
         ) END
       )
     )
     FROM incident_webhooks w JOIN pages p ON p.id=w.page_id
     JOIN incidents i ON i.page_id=p.id AND i.id=$2
     LEFT JOIN incident_updates u ON u.page_id=p.id AND u.incident_id=i.id AND u.id=$4
     WHERE w.page_id=$1 AND i.withdrawn_at IS NULL`,
    [pageId, incidentId, kind, updateId],
  );
}

/** The chat service behind a receiver's address; null for a receiver of the standard JSON. */
export function chatReceiver(url: URL): 'slack' | 'discord' | 'telegram' | null {
  if (url.origin === 'https://hooks.slack.com' && url.pathname.startsWith('/services/')) return 'slack';
  if (/^https:\/\/discord(app)?\.com$/.test(url.origin) && url.pathname.startsWith('/api/webhooks/')) return 'discord';
  if (url.origin === 'https://api.telegram.org' && /^\/bot[^/]+\/sendMessage$/.test(url.pathname)) return 'telegram';
  return null;
}

export function receiverSummary(receiver: { url: string; secret_set: boolean }) {
  const url = new URL(receiver.url);
  // These addresses contain a write credential. Never echo them to API clients.
  const path = {
    slack: '/services/[redacted]',
    discord: '/api/webhooks/[redacted]',
    telegram: '/bot[redacted]/sendMessage' + url.search,
  };
  const chat = chatReceiver(url);
  return chat ? { ...receiver, url: url.origin + path[chat] } : receiver;
}
