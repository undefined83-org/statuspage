import { createHash } from 'node:crypto';
import { tx, type Queryable } from './db.ts';
import { Series } from './maintenance.ts';

// SQL preserved from db/src/notify.rs; interval casts and text timestamps retain pg precision.
const ENQUEUE_EVENT_0 =
  "INSERT INTO notification_outbox (page_id, subscriber_id, kind, event_key, event_id, payload) SELECT s.page_id, s.id, $2, $3, $4, $5 FROM subscribers s WHERE s.page_id = $1 AND s.state = 'confirmed' AND (EXISTS ( SELECT 1 FROM subscriptions sub WHERE sub.subscriber_id = s.id AND sub.page_id = s.page_id AND (sub.component_id IS NULL OR cardinality($6::uuid[]) = 0 OR sub.component_id = ANY($6::uuid[]))) OR ($2 IN ('incident_updated','incident_resolved') AND EXISTS(SELECT 1 FROM incident_subscriptions f WHERE f.page_id=s.page_id AND f.subscriber_id=s.id AND f.incident_id=$4 AND f.ended_at IS NULL))) ON CONFLICT ON CONSTRAINT notification_outbox_dedupe_key DO NOTHING";
const PAYLOAD_CONTEXT_0 = 'SELECT name, slug FROM pages WHERE id = $1';
const PAYLOAD_CONTEXT_1 =
  'SELECT id, name FROM components WHERE page_id = $1 AND id = ANY($2) AND NOT public_hidden ORDER BY position, name';
const ENQUEUE_INCIDENT_0 =
  'SELECT title, status, impact FROM incidents WHERE id = $1 AND page_id = $2';
const ENQUEUE_INCIDENT_1 =
  'SELECT body FROM incident_updates WHERE id = $1 AND incident_id = $2 AND page_id = $3';
const ENQUEUE_INCIDENT_2 =
  'SELECT component_id FROM incident_components WHERE incident_id = $1 AND page_id = $2';
const ENQUEUE_MAINTENANCE_KEYED_0 =
  'SELECT title, body, status, scheduled_start::text AS scheduled_start, scheduled_end::text AS scheduled_end, rrule, public_hidden FROM maintenances WHERE id = $1 AND page_id = $2';
const ENQUEUE_MAINTENANCE_KEYED_1 =
  'SELECT component_id FROM maintenance_components WHERE maintenance_id = $1 AND page_id = $2';
const CANCEL_FOR_EVENT_0 =
  "UPDATE notification_outbox SET state = 'cancelled', cancelled_at = now(), cancelled_by = $3, locked_until = NULL, updated_at = now() WHERE page_id = $1 AND event_id = $2 AND state IN ('pending', 'failed')";
const SUBSCRIBE_0 = 'SELECT id FROM pages WHERE slug = $1';
const SUBSCRIBE_1 =
  'SELECT count(*) FROM components WHERE page_id = $1 AND id = ANY($2)';
const SUBSCRIBE_2 =
  'INSERT INTO subscribers (page_id, email) VALUES ($1, $2) ON CONFLICT (page_id, email) DO NOTHING';
const SUBSCRIBE_3 =
  'SELECT id, state, confirm_issued_at::text AS confirm_issued_at FROM subscribers WHERE page_id = $1 AND email = $2 FOR UPDATE';
const SUBSCRIBE_4 = 'SELECT now()::text AS now';
const SUBSCRIBE_5 =
  "UPDATE subscribers SET state = 'pending', confirm_issued_at = $2, confirm_token_hash = NULL, verified_at = NULL, unsubscribed_at = NULL WHERE id = $1";
const SUBSCRIBE_6 =
  "UPDATE notification_outbox SET state = 'cancelled', cancelled_at = now(), cancelled_by = 'superseded', locked_until = NULL, updated_at = now() WHERE subscriber_id = $1 AND kind = 'verify' AND state IN ('pending', 'failed')";
const SUBSCRIBE_7 = 'DELETE FROM subscriptions WHERE subscriber_id = $1';
const SUBSCRIBE_8 =
  'INSERT INTO subscriptions (page_id, subscriber_id, component_id) VALUES ($1, $2, NULL)';
const SUBSCRIBE_9 =
  'INSERT INTO subscriptions (page_id, subscriber_id, component_id) SELECT $1, $2, unnest($3::uuid[])';
const SUBSCRIBE_10 =
  "INSERT INTO notification_outbox (page_id, subscriber_id, kind, event_key, payload) VALUES ($1, $2, 'verify', $3, $4) ON CONFLICT ON CONSTRAINT notification_outbox_dedupe_key DO NOTHING";
const PEEK_CONFIRM_0 =
  "SELECT id FROM subscribers WHERE confirm_token_hash = $1 AND state = 'pending' AND confirm_issued_at > now() - $2::interval";
const CONFIRM_0 =
  "UPDATE subscribers SET state = 'confirmed', verified_at = now(), confirm_token_hash = NULL WHERE confirm_token_hash = $1 AND state = 'pending' AND confirm_issued_at > now() - $2::interval RETURNING id, page_id";
const PEEK_UNSUBSCRIBE_0 =
  'SELECT id FROM subscribers WHERE unsubscribe_token_hash = $1';
const UNSUBSCRIBE_0 =
  'SELECT id, page_id, state FROM subscribers WHERE unsubscribe_token_hash = $1 FOR UPDATE';
const UNSUBSCRIBE_1 =
  "UPDATE subscribers SET state = 'unsubscribed', unsubscribed_at = now(), confirm_token_hash = NULL, pending_subscription = NULL WHERE id = $1";
const UNSUBSCRIBE_2 =
  "UPDATE notification_outbox SET state = 'cancelled', cancelled_at = now(), cancelled_by = 'unsubscribe', locked_until = NULL, updated_at = now() WHERE subscriber_id = $1 AND page_id = $2 AND state IN ('pending', 'failed')";
const CLAIM_DUE_0 =
  "WITH due AS ( SELECT id FROM notification_outbox WHERE (NOT $3::boolean OR webhook_id IS NOT NULL) AND ((state = 'pending' AND next_attempt_at <= now()) OR (state = 'sending' AND locked_until < now())) ORDER BY next_attempt_at, created_at LIMIT $1 FOR UPDATE SKIP LOCKED) UPDATE notification_outbox o SET state = 'sending', attempts = o.attempts + 1, locked_until = now() + $2::interval, updated_at = now() FROM due WHERE o.id = due.id RETURNING o.id, o.page_id, o.subscriber_id, o.webhook_id, o.kind, o.event_key, o.event_id, o.payload, o.attempts";
const DELIVERY_TARGET_0 =
  'SELECT email, state, pending_subscription, confirm_issued_at::text AS confirm_issued_at FROM subscribers WHERE id = $1 AND page_id = $2';
const STORE_UNSUBSCRIBE_HASH_0 =
  'UPDATE subscribers SET unsubscribe_token_hash = $2 WHERE id = $1 AND unsubscribe_token_hash IS DISTINCT FROM $2';
const STORE_CONFIRM_HASH_0 =
  "UPDATE subscribers SET confirm_token_hash = $3 WHERE id = $1 AND (state = 'pending' OR pending_subscription IS NOT NULL) AND confirm_issued_at = $2";
const RENEW_LEASE_0 =
  "UPDATE notification_outbox SET locked_until = now() + $3::interval, updated_at = now() WHERE id = $1 AND state = 'sending' AND attempts = $2";
// Not fenced on the attempt: a late worker that did deliver must stop a newer attempt from retrying.
const MARK_SENT_0 =
  "UPDATE notification_outbox SET state = 'sent', sent_at = now(), locked_until = NULL, updated_at = now() " +
  "WHERE id = $1 AND state = 'sending'";
const MARK_RETRY_0 =
  "UPDATE notification_outbox SET state = 'pending', next_attempt_at = now() + $3::interval, locked_until = NULL, " +
  "last_error = $4, updated_at = now() WHERE id = $1 AND state = 'sending' AND attempts = $2";
const MARK_FAILED_0 =
  "UPDATE notification_outbox SET state = 'failed', failed_at = now(), locked_until = NULL, last_error = $3, " +
  "updated_at = now() WHERE id = $1 AND state = 'sending' AND attempts = $2";
const MARK_INELIGIBLE_0 =
  "UPDATE notification_outbox SET state = 'cancelled', cancelled_at = now(), cancelled_by = 'worker:ineligible', " +
  "locked_until = NULL, updated_at = now() WHERE id = $1 AND state = 'sending' AND attempts = $2";
const OUTBOX_COUNTS_0 =
  'SELECT state, count(*) FROM notification_outbox WHERE page_id = $1 GROUP BY state';
const SUBSCRIBER_COUNTS_0 =
  'SELECT state, count(*) FROM subscribers WHERE page_id = $1 GROUP BY state';
const OUTBOX_ROWS_0 =
  "SELECT id, subscriber_id, channel, kind, event_id, state, attempts, last_error, created_at::text AS created_at, updated_at::text AS updated_at, (CASE WHEN state = 'pending' THEN next_attempt_at END)::text AS next_attempt_at, sent_at::text AS sent_at, cancelled_by FROM notification_outbox WHERE page_id = $1 ORDER BY CASE state WHEN 'failed' THEN 0 WHEN 'sending' THEN 1 WHEN 'pending' THEN 2 ELSE 3 END, updated_at DESC, id LIMIT $2";
const RETRY_0 =
  "UPDATE notification_outbox SET state = 'pending', attempts = 0, next_attempt_at = now(), failed_at = NULL, locked_until = NULL, updated_at = now() WHERE id = $1";
const CANCEL_0 =
  "UPDATE notification_outbox SET state = 'cancelled', cancelled_at = now(), cancelled_by = $2, locked_until = NULL, updated_at = now() WHERE id = $1";
const LOCK_FOR_OPERATOR_0 =
  'SELECT page_id, state FROM notification_outbox WHERE id = $1 FOR UPDATE';
const FAILED_IDS_0 =
  "SELECT id FROM notification_outbox WHERE page_id = $1 AND state = 'failed' ORDER BY id";

export const CONFIRM_TTL = 72 * 3600 * 1000;
export const RESEND_INTERVAL = 10 * 60 * 1000;
export type TokenPurpose = 'confirm' | 'unsubscribe';
export const tokenPrefix = (purpose: TokenPurpose): string =>
  purpose === 'confirm' ? 'spc_' : 'spu_';
export const EVENT_KINDS = [
  'verify',
  'incident_created',
  'incident_updated',
  'incident_resolved',
  'maintenance_scheduled',
  'maintenance_reminder',
  'maintenance_started',
  'maintenance_completed',
] as const;
export type EventKind = (typeof EVENT_KINDS)[number];
/**
 * The event key of a maintenance reminder, for a `maintenances m` row: the id
 * and the start in epoch milliseconds, so a moved window is reminded again.
 */
export const REMINDER_KEY_SQL =
  "m.id::text || ':reminder:' || floor(extract(epoch FROM m.scheduled_start) * 1000)::bigint";
export const parseEventKind = (s: string): EventKind | null =>
  EVENT_KINDS.includes(s as EventKind) ? (s as EventKind) : null;
export const forMaintenanceStatus = (s: string): EventKind | null =>
  (
    ({
      scheduled: 'maintenance_scheduled',
      in_progress: 'maintenance_started',
      completed: 'maintenance_completed',
    }) as const
  )[s as 'scheduled'] ?? null;
export function normalizeEmail(raw: string): string {
  const email = raw.trim().replace(/[A-Z]/g, (c) => c.toLowerCase());
  const [local = '', domain = '', ...rest] = email.split('@');
  if (
    !email ||
    Buffer.byteLength(email) > 254 ||
    rest.length ||
    !local ||
    local.length > 64 ||
    local.startsWith('.') ||
    local.endsWith('.') ||
    local.includes('..') ||
    !/^[a-z0-9!#$%&'*+\-/=?^_`{|}~.]+$/i.test(local) ||
    !domain.includes('.') ||
    !domain
      .split('.')
      .every(
        (l) =>
          l.length > 0 &&
          l.length <= 63 &&
          /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(l),
      )
  )
    throw new Error('invalid email address');
  return email;
}
export const tokenHash = (token: string): string =>
  createHash('sha256').update(token).digest('hex');
export const tokenWellFormed = (
  purpose: TokenPurpose,
  token: string,
): boolean =>
  new RegExp(`^${tokenPrefix(purpose)}[A-Za-z0-9_-]{43}$`).test(token);
// String timestamps retain all six Postgres fractional digits; bigint is unix nanoseconds.
export function verifyEventKey(at: string | Date | bigint): string {
  if (typeof at === 'bigint') return (at / 1000n).toString();
  if (at instanceof Date) return (BigInt(at.getTime()) * 1000n).toString();
  const fraction = /\.(\d+)/.exec(at)?.[1] ?? '';
  const whole = at.replace(/\.\d+/, '');
  return (
    BigInt(Date.parse(whole)) * 1000n +
    BigInt((fraction + '000000').slice(0, 6))
  ).toString();
}
export interface Event {
  page_id: string;
  kind: EventKind;
  event_key: string;
  event_id: string;
  component_ids: string[];
  payload: Record<string, unknown>;
}
export interface Claimed {
  id: string;
  page_id: string;
  subscriber_id: string | null;
  webhook_id: string | null;
  kind: string;
  event_key: string;
  event_id?: string | null;
  payload: Record<string, unknown>;
  attempts: number;
}
export interface DeliveryTarget {
  email: string;
  confirm_issued_at: string | null;
}
export type SubscribeOutcome =
  | 'verification_queued'
  | 'throttled'
  | 'already_confirmed';
export class SubscribeError extends Error {
  readonly code: 'page_not_found' | 'unknown_component';
  constructor(code: 'page_not_found' | 'unknown_component') {
    super(
      code === 'page_not_found'
        ? 'page not found'
        : 'component not found on page',
    );
    this.code = code;
  }
}
const interval = (ms: number): string => `${ms} milliseconds`;
async function inTx<T>(
  db: Queryable,
  fn: (q: Queryable) => Promise<T>,
): Promise<T> {
  return tx(db, fn);
}
const count = async (
  db: Queryable,
  sql: string,
  args: unknown[],
): Promise<number> => (await db.query(sql, args)).rowCount ?? 0;
async function payloadContext(
  db: Queryable,
  pageId: string,
  ids: string[],
): Promise<Record<string, unknown>> {
  const {
    rows: [page],
  } = await db.query(PAYLOAD_CONTEXT_0, [pageId]);
  if (!page) throw new Error('page not found');
  const { rows } = await db.query(PAYLOAD_CONTEXT_1, [pageId, ids]);
  return {
    page_name: page.name,
    page_slug: page.slug,
    components: rows.map((r) => r.name),
    component_ids: rows.map((r) => r.id),
  };
}
export async function enqueueEvent(
  db: Queryable,
  event: Event,
): Promise<number> {
  return tx(db,async q=>{
    await q.query(`INSERT INTO notification_events(page_id,kind,event_key,event_id,component_ids)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
      [event.page_id,event.kind,event.event_key,event.event_id,event.component_ids]);
    const inserted=await count(q, ENQUEUE_EVENT_0, [event.page_id,event.kind,event.event_key,event.event_id,event.payload,event.component_ids]);
    if(event.kind==='incident_resolved')await q.query('UPDATE incident_subscriptions SET ended_at=coalesce(ended_at,now()) WHERE page_id=$1 AND incident_id=$2',[event.page_id,event.event_id]);
    return inserted;
  });
}
export async function enqueueIncident(
  db: Queryable,
  pageId: string,
  incidentId: string,
  kind: EventKind,
  updateId: string,
): Promise<number> {
  const {
    rows: [incident],
  } = await db.query(ENQUEUE_INCIDENT_0, [incidentId, pageId]);
  const {
    rows: [update],
  } = await db.query(ENQUEUE_INCIDENT_1, [updateId, incidentId, pageId]);
  if (!incident || !update) throw new Error('incident or update not found');
  const ids = (
    await db.query(ENQUEUE_INCIDENT_2, [incidentId, pageId])
  ).rows.map((r) => r.component_id as string);
  return enqueueEvent(db, {
    page_id: pageId,
    kind,
    event_key: kind === 'incident_created' ? incidentId : updateId,
    event_id: incidentId,
    component_ids: ids,
    payload: {
      ...(await payloadContext(db, pageId, ids)),
      ...incident,
      body: update.body,
    },
  });
}
// Format UTC like time::serde::rfc3339 without rounding database microseconds.
function rfc3339(at: string | Date): string {
  const date = at instanceof Date ? at : new Date(at);
  const fraction =
    (at instanceof Date
      ? date.toISOString().match(/\.(\d+)/)?.[1]
      : at.match(/\.(\d+)/)?.[1]
    )?.replace(/0+$/, '') ?? '';
  return (
    date.toISOString().slice(0, 19) + (fraction ? `.${fraction}` : '') + 'Z'
  );
}
export async function enqueueMaintenanceKeyed(
  db: Queryable,
  pageId: string,
  maintenanceId: string,
  kind: EventKind,
  eventKey: string,
): Promise<number> {
  const {
    rows: [m],
  } = await db.query(ENQUEUE_MAINTENANCE_KEYED_0, [maintenanceId, pageId]);
  if (!m) throw new Error('maintenance not found');
  // Hidden from the public page: no subscriber notice (status-page#62).
  if (m.public_hidden) return 0;
  const ids = (
    await db.query(ENQUEUE_MAINTENANCE_KEYED_1, [maintenanceId, pageId])
  ).rows.map((r) => r.component_id as string);
  return enqueueEvent(db, {
    page_id: pageId,
    kind,
    event_key: eventKey,
    event_id: maintenanceId,
    component_ids: ids,
    payload: {
      ...(await payloadContext(db, pageId, ids)),
      title: m.title,
      body: m.body,
      status: m.status,
      scheduled_start: rfc3339(m.scheduled_start),
      scheduled_end: rfc3339(m.scheduled_end),
      recurrence: (() => {
        try {
          return m.rrule
            ? Series.from_stored(
                m.rrule,
                new Date(m.scheduled_start),
                new Date(m.scheduled_end),
              ).describe()
            : null;
        } catch {
          return null;
        }
      })(),
    },
  });
}
export const enqueueMaintenance = (
  db: Queryable,
  pageId: string,
  maintenanceId: string,
  kind: EventKind,
): Promise<number> =>
  enqueueMaintenanceKeyed(db, pageId, maintenanceId, kind, maintenanceId);
export const cancelForEvent = (
  db: Queryable,
  pageId: string,
  eventId: string,
  by: string,
): Promise<number> => count(db, CANCEL_FOR_EVENT_0, [pageId, eventId, by]);
export async function subscribe(
  db: Queryable,
  slug: string,
  email: string,
  componentIds?: string[] | null,
): Promise<SubscribeOutcome> {
  return inTx(db, async (q) => {
    const {
      rows: [page],
    } = await q.query(SUBSCRIBE_0, [slug]);
    if (!page) throw new SubscribeError('page_not_found');
    const wanted = [...new Set(componentIds ?? [])].sort();
    if (
      wanted.length &&
      Number((await q.query(SUBSCRIBE_1, [page.id, wanted])).rows[0].count) !==
        wanted.length
    )
      throw new SubscribeError('unknown_component');
    await q.query(SUBSCRIBE_2, [page.id, email]);
    const {
      rows: [s],
    } = await q.query(SUBSCRIBE_3, [page.id, email]);
    if (s.state === 'confirmed') return 'already_confirmed';
    const now = (await q.query(SUBSCRIBE_4)).rows[0].now as string;
    if (
      s.confirm_issued_at &&
      BigInt(verifyEventKey(now)) -
        BigInt(verifyEventKey(s.confirm_issued_at)) <
        BigInt(RESEND_INTERVAL) * 1000n
    )
      return 'throttled';
    await q.query(SUBSCRIBE_5, [s.id, now]);
    await q.query(SUBSCRIBE_6, [s.id]);
    await q.query(SUBSCRIBE_7, [s.id]);
    await q.query(
      wanted.length ? SUBSCRIBE_9 : SUBSCRIBE_8,
      wanted.length ? [page.id, s.id, wanted] : [page.id, s.id],
    );
    await q.query(SUBSCRIBE_10, [
      page.id,
      s.id,
      verifyEventKey(now),
      {
        ...(await payloadContext(q, page.id, wanted)),
        whole_page: wanted.length === 0,
      },
    ]);
    return 'verification_queued';
  });
}
export async function peekConfirm(
  db: Queryable,
  token: string,
): Promise<string | null> {
  return tokenWellFormed('confirm', token)
    ? ((
        await db.query(PEEK_CONFIRM_0, [
          tokenHash(token),
          interval(CONFIRM_TTL),
        ])
      ).rows[0]?.id ?? null)
    : null;
}
async function auditSubscriber(
  db: Queryable,
  id: string,
  pageId: string,
  action: string,
  before: string,
  after: string,
): Promise<void> {
  await db.query(
    "INSERT INTO audit_log (page_id, actor, action, entity_type, entity_id, before, after) VALUES ($1,$2,$3,'subscriber',$4,$5,$6)",
    [
      pageId,
      `subscriber:${id}`,
      action,
      id,
      { state: before },
      { state: after },
    ],
  );
}
export async function confirm(
  db: Queryable,
  token: string,
): Promise<[string, string] | null> {
  if (!tokenWellFormed('confirm', token)) return null;
  return inTx(db, async (q) => {
    const r = (
      await q.query(CONFIRM_0, [tokenHash(token), interval(CONFIRM_TTL)])
    ).rows[0];
    if (!r) return null;
    await auditSubscriber(
      q,
      r.id,
      r.page_id,
      'confirm',
      'pending',
      'confirmed',
    );
    return [r.id, r.page_id];
  });
}
export async function peekUnsubscribe(
  db: Queryable,
  token: string,
): Promise<string | null> {
  return tokenWellFormed('unsubscribe', token)
    ? ((await db.query(PEEK_UNSUBSCRIBE_0, [tokenHash(token)])).rows[0]?.id ??
        null)
    : null;
}
export async function unsubscribe(
  db: Queryable,
  token: string,
): Promise<[string, string] | null> {
  if (!tokenWellFormed('unsubscribe', token)) return null;
  return inTx(db, async (q) => {
    const r = (await q.query(UNSUBSCRIBE_0, [tokenHash(token)])).rows[0];
    if (!r) return null;
    if (r.state !== 'unsubscribed') {
      await q.query(UNSUBSCRIBE_1, [r.id]);
      await q.query(UNSUBSCRIBE_2, [r.id, r.page_id]);
      await auditSubscriber(
        q,
        r.id,
        r.page_id,
        'unsubscribe',
        r.state,
        'unsubscribed',
      );
    }
    return [r.id, r.page_id];
  });
}
export async function claimDue(
  db: Queryable,
  limit: number,
  leaseMs: number,
  webhooksOnly = false,
): Promise<Claimed[]> {
  // webhooksOnly (mail disabled) claims incident webhooks and leaves mail rows pending.
  return (
    await db.query<Claimed>(CLAIM_DUE_0, [limit, interval(leaseMs), webhooksOnly])
  ).rows;
}
export async function deliveryTarget(
  db: Queryable,
  row: Claimed,
): Promise<DeliveryTarget | null> {
  const s = (
    await db.query(DELIVERY_TARGET_0, [row.subscriber_id, row.page_id])
  ).rows[0];
  if (
    !s ||
    (row.kind === 'verify'
      ? (s.state !== 'pending' && !s.pending_subscription) ||
        !s.confirm_issued_at ||
        verifyEventKey(s.confirm_issued_at) !== row.event_key
      : s.state !== 'confirmed')
  )
    return null;
  return { email: s.email, confirm_issued_at: s.confirm_issued_at };
}
// Visibility is rechecked at delivery: mail queued before a maintenance or
// component was hidden must not announce it (status-page#62).
export async function publicPayload(
  db: Queryable,
  row: Claimed,
): Promise<Record<string, unknown> | null> {
  if (row.kind.startsWith('maintenance_') && row.event_id) {
    const m = (await db.query(
      `SELECT m.public_hidden, m.status, m.scheduled_start > now() AS upcoming, ${REMINDER_KEY_SQL} AS reminder_key
       FROM maintenances m WHERE m.id=$1 AND m.page_id=$2`, [row.event_id, row.page_id])).rows[0];
    if (m?.public_hidden) return null;
    // A reminder holds only for the start it names and only until then.
    if (row.kind === 'maintenance_reminder'
      && !(m && m.status === 'scheduled' && m.upcoming && m.reminder_key === row.event_key)) return null;
  }
  const names = row.payload.components;
  if (!Array.isArray(names)) return row.payload;
  const hidden = (await db.query<{ id: string; name: string }>('SELECT id, name FROM components WHERE page_id=$1 AND public_hidden', [row.page_id])).rows;
  if (!hidden.length) return row.payload;
  const ids = row.payload.component_ids;
  // Payloads carry ids in name order since status-page#62; older rows match by name.
  const keep = Array.isArray(ids) && ids.length === names.length
    ? (_: unknown, i: number) => !hidden.some((c) => c.id === ids[i])
    : (n: unknown) => !hidden.some((c) => c.name === n);
  const kept = names.map((n, i) => [n, keep(n, i), Array.isArray(ids) ? ids[i] : undefined] as const).filter(([, k]) => k);
  return {
    ...row.payload,
    components: kept.map(([n]) => n),
    ...(Array.isArray(ids) && ids.length === names.length && { component_ids: kept.map(([, , id]) => id) }),
  };
}
export async function storeUnsubscribeHash(
  db: Queryable,
  id: string,
  hash: string,
): Promise<void> {
  await db.query(STORE_UNSUBSCRIBE_HASH_0, [id, hash]);
}
export async function storeConfirmHash(
  db: Queryable,
  id: string,
  issued: string,
  hash: string,
): Promise<boolean> {
  return (await count(db, STORE_CONFIRM_HASH_0, [id, issued, hash])) === 1;
}
export async function renewLease(
  db: Queryable,
  row: Claimed,
  leaseMs: number,
): Promise<boolean> {
  return (
    (await count(db, RENEW_LEASE_0, [
      row.id,
      row.attempts,
      interval(leaseMs),
    ])) === 1
  );
}
export async function markSent(db: Queryable, id: string): Promise<boolean> {
  return (await count(db, MARK_SENT_0, [id])) === 1;
}
export async function markRetry(
  db: Queryable,
  id: string,
  attempts: number,
  backoffMs: number,
  error: string,
): Promise<boolean> {
  return (
    (await count(db, MARK_RETRY_0, [id, attempts, interval(backoffMs), error])) === 1
  );
}
export async function markFailed(
  db: Queryable,
  id: string,
  attempts: number,
  error: string,
): Promise<boolean> {
  return (await count(db, MARK_FAILED_0, [id, attempts, error])) === 1;
}
export async function markIneligible(
  db: Queryable,
  id: string,
  attempts: number,
): Promise<boolean> {
  return (await count(db, MARK_INELIGIBLE_0, [id, attempts])) === 1;
}
export interface OutboxCounts {
  pending: number;
  sending: number;
  sent: number;
  failed: number;
  cancelled: number;
}
export interface SubscriberCounts {
  pending: number;
  confirmed: number;
  unsubscribed: number;
}
export async function outboxCounts(
  db: Queryable,
  pageId: string,
): Promise<OutboxCounts> {
  const counts: OutboxCounts = {
    pending: 0,
    sending: 0,
    sent: 0,
    failed: 0,
    cancelled: 0,
  };
  for (const r of (await db.query(OUTBOX_COUNTS_0, [pageId])).rows)
    if (r.state in counts)
      counts[r.state as keyof OutboxCounts] = Number(r.count);
  return counts;
}
export async function subscriberCounts(
  db: Queryable,
  pageId: string,
): Promise<SubscriberCounts> {
  const counts: SubscriberCounts = {
    pending: 0,
    confirmed: 0,
    unsubscribed: 0,
  };
  for (const r of (await db.query(SUBSCRIBER_COUNTS_0, [pageId])).rows)
    if (r.state in counts)
      counts[r.state as keyof SubscriberCounts] = Number(r.count);
  return counts;
}
export interface OutboxRow {
  id: string;
  subscriber_id: string | null;
  channel: 'email' | 'webhook';
  kind: string;
  event_id: string | null;
  state: string;
  attempts: number;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  next_attempt_at: string | null;
  sent_at: string | null;
  cancelled_by: string | null;
}
export async function outboxRows(
  db: Queryable,
  pageId: string,
  limit: number,
): Promise<OutboxRow[]> {
  return (await db.query<OutboxRow>(OUTBOX_ROWS_0, [pageId, limit])).rows.map(
    (r) => ({
      ...r,
      created_at: rfc3339(r.created_at),
      updated_at: rfc3339(r.updated_at),
      next_attempt_at:
        r.next_attempt_at === null ? null : rfc3339(r.next_attempt_at),
      sent_at: r.sent_at === null ? null : rfc3339(r.sent_at),
    }),
  );
}
export type OperatorAction =
  | { kind: 'done'; page_id: string; before: string }
  | { kind: 'conflict'; state: string }
  | { kind: 'not_found' };
async function lockForOperator(
  db: Queryable,
  id: string,
  allowed: string[],
): Promise<OperatorAction> {
  const r = (await db.query(LOCK_FOR_OPERATOR_0, [id])).rows[0];
  return !r
    ? { kind: 'not_found' }
    : !allowed.includes(r.state)
      ? { kind: 'conflict', state: r.state }
      : { kind: 'done', page_id: r.page_id, before: r.state };
}
export async function retry(
  db: Queryable,
  id: string,
): Promise<OperatorAction> {
  const r = await lockForOperator(db, id, ['failed']);
  if (r.kind === 'done') await db.query(RETRY_0, [id]);
  return r;
}
export async function cancel(
  db: Queryable,
  id: string,
  by: string,
): Promise<OperatorAction> {
  const r = await lockForOperator(db, id, ['pending', 'failed']);
  if (r.kind === 'done') await db.query(CANCEL_0, [id, by]);
  return r;
}
export async function failedIds(
  db: Queryable,
  pageId: string,
): Promise<string[]> {
  return (await db.query(FAILED_IDS_0, [pageId])).rows.map((r) => r.id);
}
// Rust-spelling aliases let independent ports adopt the module without wrappers.
export {
  normalizeEmail as normalize_email,
  tokenHash as token_hash,
  tokenWellFormed as token_well_formed,
  verifyEventKey as verify_event_key,
  enqueueEvent as enqueue_event,
  enqueueIncident as enqueue_incident,
  enqueueMaintenance as enqueue_maintenance,
  enqueueMaintenanceKeyed as enqueue_maintenance_keyed,
  cancelForEvent as cancel_for_event,
  peekConfirm as peek_confirm,
  peekUnsubscribe as peek_unsubscribe,
  claimDue as claim_due,
  deliveryTarget as delivery_target,
  storeUnsubscribeHash as store_unsubscribe_hash,
  storeConfirmHash as store_confirm_hash,
  renewLease as renew_lease,
  markSent as mark_sent,
  markRetry as mark_retry,
  markFailed as mark_failed,
  markIneligible as mark_ineligible,
  outboxCounts as outbox_counts,
  subscriberCounts as subscriber_counts,
  outboxRows as outbox_rows,
  failedIds as failed_ids,
};
