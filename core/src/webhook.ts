import { lookup } from 'node:dns/promises';
import { addAbortListener } from 'node:events';
import { BlockList, isIP } from 'node:net';
import type { Queryable } from './db.ts';

const reserved = new BlockList();
for (const [network, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) reserved.addSubnet(network, bits);

const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
for (const [network, bits] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
] as const) reserved.addSubnet(network, bits, 'ipv6');

export async function resolveWebhook(raw: string, signal = AbortSignal.timeout(5000)) {
  const url = URL.parse(raw);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.hash)
    throw new Error('Webhook URL must use HTTPS without credentials or a fragment');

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
  if (!addresses.length || addresses.some(({ address, family }) =>
    family === 4 ? reserved.check(address) :
      family !== 6 || !globalV6.check(address, 'ipv6') || reserved.check(address, 'ipv6'),
  )) throw new Error('Webhook hostname must resolve only to public addresses');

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
