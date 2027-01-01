import { tx, type Queryable } from './db.ts';
import { normalizeEmail, tokenHash, tokenWellFormed, verifyEventKey } from './notify.ts';
export type Preference = {
    type: 'page' | 'components' | 'incident' | 'manage';
    component_ids: string[];
    incident_id?: string;
    replace_all?: boolean;
};
export class PreferenceError extends Error {
}
const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
export async function validatePreference(db: Queryable, pageId: string, raw: Record<string, unknown>): Promise<Preference> {
    const type = raw.type ?? (Array.isArray(raw.component_ids) && raw.component_ids.length ? 'components' : 'page');
    if (!['page', 'components', 'incident', 'manage'].includes(String(type)))
        throw new PreferenceError('Choose a subscription type.');
    const ids = raw.component_ids ?? [];
    if (!Array.isArray(ids) || ids.length > 200 || ids.some(id => typeof id !== 'string' || !UUID.test(id)))
        throw new PreferenceError('Invalid services.');
    const component_ids = [...new Set((ids as string[]).map(id => id.toLowerCase()))];
    if (type === 'components' && !component_ids.length)
        throw new PreferenceError('Pick at least one service.');
    // KEY SHARE holds the components until the request commits, so a delete
    // waits and then sees the pending request instead of racing past it.
    if (component_ids.length && (await db.query('SELECT id FROM components WHERE page_id=$1 AND id=ANY($2::uuid[]) AND NOT public_hidden ORDER BY id FOR KEY SHARE', [pageId, component_ids])).rowCount !== component_ids.length)
        throw new PreferenceError('Service not found on this page.');
    if (type === 'incident') {
        if (typeof raw.incident_id !== 'string' || !UUID.test(raw.incident_id))
            throw new PreferenceError('Invalid incident.');
        const i = (await db.query(
            "SELECT id FROM incidents WHERE page_id=$1 AND id=$2::uuid AND status<>'resolved' AND withdrawn_at IS NULL",
            [pageId, raw.incident_id.toLowerCase()],
        )).rows[0];
        if (!i)
            throw new PreferenceError('This incident has ended. Follow its services for future incidents.');
        return { type, component_ids: [], incident_id: i.id };
    }
    return { type: type as Preference['type'], component_ids: type === 'components' ? component_ids : [] };
}
export async function requestSubscription(db: Queryable, slug: string, rawEmail: string, raw: Record<string, unknown>) {
    let email: string;
    try {
        email = normalizeEmail(rawEmail);
    }
    catch {
        throw new PreferenceError('That email address does not look valid.');
    }
    await tx(db, async (q) => {
        const p = (await q.query('SELECT id,name,slug FROM pages WHERE slug=$1', [slug])).rows[0];
        if (!p)
            throw new PreferenceError('Page not found.');
        const pref = await validatePreference(q, p.id, raw);
        await q.query('INSERT INTO subscribers(page_id,email) VALUES($1,$2) ON CONFLICT DO NOTHING', [p.id, email]);
        const s = (await q.query('SELECT * FROM subscribers WHERE page_id=$1 AND email=$2 FOR UPDATE', [p.id, email])).rows[0];
        if (s.state === 'unsubscribed')
            pref.replace_all = true;
        const clock = (await q.query('SELECT now()::text AS at')).rows[0].at;
        if (s.confirm_issued_at && Date.parse(clock) - new Date(s.confirm_issued_at).getTime() < 600000)
            return;
        // An existing verified address retains all active preferences until proof of ownership.
        await q.query(`UPDATE subscribers SET pending_subscription=$2,confirm_issued_at=$3,confirm_token_hash=NULL,
      state=CASE WHEN state='confirmed' THEN state ELSE 'pending' END WHERE id=$1`, [s.id, pref, clock]);
        await q.query("UPDATE notification_outbox SET state='cancelled',cancelled_at=now(),cancelled_by='superseded',updated_at=now(),locked_until=NULL WHERE subscriber_id=$1 AND kind='verify' AND state IN ('pending','failed')", [s.id]);
        const components = (await q.query('SELECT name FROM components WHERE page_id=$1 AND id=ANY($2::uuid[]) AND NOT public_hidden ORDER BY position,name', [p.id, pref.component_ids])).rows.map(c => c.name);
        const incident = pref.incident_id ? (await q.query('SELECT title FROM incidents WHERE id=$1 AND page_id=$2', [pref.incident_id, p.id])).rows[0]?.title : undefined;
        await q.query(`INSERT INTO notification_outbox(page_id,subscriber_id,kind,event_key,payload) VALUES($1,$2,'verify',$3,$4) ON CONFLICT DO NOTHING`, [p.id, s.id, verifyEventKey(clock), { page_name: p.name, page_slug: p.slug, components, whole_page: pref.type === 'page', subscription_type: pref.type, incident_title: incident }]);
    });
}
export async function addPreference(db: Queryable, pageId: string, subscriberId: string, pref: Preference) {
    if (pref.type === 'manage')
        return;
    if (pref.type === 'incident') {
        await db.query(`INSERT INTO incident_subscriptions(page_id,subscriber_id,incident_id)
      SELECT $1,$2,id FROM incidents WHERE page_id=$1 AND id=$3 AND status<>'resolved' AND withdrawn_at IS NULL ON CONFLICT(subscriber_id,incident_id) DO UPDATE SET ended_at=NULL,created_at=now()`, [pageId, subscriberId, pref.incident_id]);
    }
    else {
        // Keep component choices when page-wide mail is enabled, so they can coexist in manage.
        // A component deleted since the request is skipped, not a failed confirmation.
        if (pref.type === 'page')
            await db.query(`INSERT INTO subscriptions(page_id,subscriber_id,component_id) VALUES($1,$2,NULL) ON CONFLICT DO NOTHING`, [pageId, subscriberId]);
        else
            await db.query(`INSERT INTO subscriptions(page_id,subscriber_id,component_id) SELECT $1,$2,c.id FROM components c WHERE c.page_id=$1 AND c.id=ANY($3::uuid[]) AND NOT c.public_hidden ON CONFLICT DO NOTHING`, [pageId, subscriberId, pref.component_ids]);
    }
}
export async function confirmSubscription(db: Queryable, token: string) {
    if (!tokenWellFormed('confirm', token))
        return null;
    return tx(db, async (q) => {
        const s = (await q.query(`SELECT * FROM subscribers WHERE confirm_token_hash=$1 AND confirm_issued_at>now()-interval '72 hours' AND (state='pending' OR pending_subscription IS NOT NULL) FOR UPDATE`, [tokenHash(token)])).rows[0];
        if (!s)
            return null;
        const pref = s.pending_subscription as Preference | null;
        if (s.state === 'unsubscribed')
            return null;
        // Check again inside the confirmation transaction. Resolution can race the
        // public landing page's read; never confirm an already-ended follow.
        if (pref?.incident_id && !(await q.query("SELECT id FROM incidents WHERE id=$1 AND page_id=$2 AND status<>'resolved' AND withdrawn_at IS NULL FOR SHARE", [pref.incident_id, s.page_id])).rows.length)
            return null;
        if (pref?.replace_all) {
            await q.query('DELETE FROM subscriptions WHERE subscriber_id=$1', [s.id]);
            await q.query('DELETE FROM incident_subscriptions WHERE subscriber_id=$1', [s.id]);
        }
        if (pref)
            await addPreference(q, s.page_id, s.id, pref);
        await q.query("UPDATE subscribers SET state='confirmed',verified_at=coalesce(verified_at,now()),unsubscribed_at=NULL,pending_subscription=NULL,confirm_token_hash=NULL WHERE id=$1", [s.id]);
        await q.query(`INSERT INTO audit_log(page_id,actor,action,entity_type,entity_id,before,after) VALUES($1,$2,'confirm','subscriber',$3,$4,$5)`, [s.page_id, 'subscriber:' + s.id, s.id, { state: s.state }, { state: 'confirmed', preference: pref }]);
        return { id: s.id, page_id: s.page_id, preference: pref };
    });
}
// Timeline imports do not enqueue mail. Union them with the notice ledger so
// imported history and quiet pages contribute too, without duplicating openings.
export const FORECAST_SQL = `WITH events AS (
 SELECT kind,event_key,event_id,component_ids,created_at,0 AS priority FROM notification_events e
 WHERE page_id=$1 AND NOT EXISTS(SELECT 1 FROM maintenances m WHERE m.id=e.event_id AND m.page_id=e.page_id AND m.public_hidden) AND created_at >= $2::timestamptz-interval '90 days' AND created_at <= $2::timestamptz
 UNION ALL
 SELECT 'incident_created',i.id::text,i.id,
 ARRAY(SELECT component_id FROM incident_components WHERE incident_id=i.id AND page_id=i.page_id),i.created_at,1
 FROM incidents i WHERE i.page_id=$1 AND i.withdrawn_at IS NULL AND i.created_at >= $2::timestamptz-interval '90 days' AND i.created_at <= $2::timestamptz
 UNION ALL
 SELECT CASE WHEN u.status='resolved' THEN 'incident_resolved' ELSE 'incident_updated' END,u.id::text,u.incident_id,
 ARRAY(SELECT component_id FROM incident_components WHERE incident_id=u.incident_id AND page_id=u.page_id),u.created_at,1
 FROM incident_updates u JOIN incidents i ON i.id=u.incident_id AND i.page_id=u.page_id
 WHERE u.page_id=$1 AND i.withdrawn_at IS NULL AND u.created_at >= $2::timestamptz-interval '90 days' AND u.created_at <= $2::timestamptz
 AND u.id<>(SELECT id FROM incident_updates WHERE incident_id=u.incident_id AND page_id=u.page_id ORDER BY created_at,id LIMIT 1)
 UNION ALL
 SELECT 'maintenance_scheduled',m.id::text,m.id,
 ARRAY(SELECT component_id FROM maintenance_components WHERE maintenance_id=m.id AND page_id=m.page_id),m.created_at,1
 FROM maintenances m WHERE m.page_id=$1 AND NOT m.public_hidden AND m.created_at >= $2::timestamptz-interval '90 days' AND m.created_at <= $2::timestamptz
) SELECT DISTINCT ON(kind,event_key) kind,event_id,component_ids,created_at FROM events ORDER BY kind,event_key,priority`;
export async function forecastHistory(db: Queryable, pageId: string, now = new Date()) {
    const rows = (await db.query(FORECAST_SQL, [pageId, now])).rows;
    return rows.map(r => ({ kind: r.kind as string, event_id: r.event_id as string, component_ids: r.component_ids as string[], at: new Date(r.created_at).toISOString() }));
}
export type ForecastEvent = Awaited<ReturnType<typeof forecastHistory>>[number];
export { forecast } from './forecast.ts';
