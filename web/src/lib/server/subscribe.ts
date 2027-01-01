import { render } from 'svelte/server';
import SubscriptionScreen from '$lib/components/SubscriptionScreen.svelte';
import type { Queryable } from './db';
import { tx } from './db';
import { HttpError, body, json, retryable, text, uuid, required } from './http';
import { requestSubscription, confirmSubscription, validatePreference, PreferenceError, type Preference } from '@status-page/core/subscriptions';
import { tokenHash, tokenWellFormed, unsubscribe } from '@status-page/core/notify';
import { subscriptionContext } from './subscription-context';
import { page_by_slug } from './contract';
import { page_path, root_slug } from './root';
import { sign_value, verify_value, sessionKey, from_cookie_header, set_cookie } from './session';
import { record } from './mutations';
import { mediaTypeOf } from './media-type';
const cookieName = '__Host-sp_subscriber';
function browserWrite(request: Request) {
    const origin = request.headers.get('origin');
    if (origin === 'null')
        throw new HttpError(403);
    if (origin !== null) {
        const target = process.env.STATUS_PAGE_PUBLIC_URL?.trim() || process.env.STATUS_PAGE_OIDC_REDIRECT_URI?.trim() || request.url;
        let expected: string;
        try {
            expected = new URL(target).origin;
        } catch {
            throw new HttpError(403);
        }
        if (expected === 'null' || origin !== expected)
            throw new HttpError(403);
    }
    if (['cross-site', 'same-site'].includes(request.headers.get('sec-fetch-site') ?? ''))
        throw new HttpError(403);
}
function subscriberSession(request: Request) { const key = sessionKey(), raw = from_cookie_header(request.headers.get('cookie'), cookieName); if (!key || !raw)
    return null; const value = verify_value(raw, key); return value && value.exp > Date.now() && uuid(value.id) && uuid(value.page_id) ? value : null; }
async function input(request: Request) {
    const type = mediaTypeOf(request.headers.get('content-type'));
    if (type === 'application/json')
        return body(request, 8192);
    if (type !== 'multipart/form-data' && type !== 'application/x-www-form-urlencoded')
        throw new HttpError(415);
    const reader = request.body?.getReader();
    if (!reader)
        throw new HttpError(400);
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
        for (;;) {
            const { value, done } = await reader.read();
            if (done)
                break;
            bytes += value.length;
            if (bytes > 16384) {
                await reader.cancel();
                throw new HttpError(413);
            }
            chunks.push(value);
        }
    }
    finally {
        reader.releaseLock();
    }
    const raw = Buffer.concat(chunks);
    let data: FormData;
    try {
        data = await new Request(request.url, { method: 'POST', headers: request.headers, body: raw }).formData();
    } catch {
        throw new HttpError(400, 'Invalid form data');
    }
    const b: Record<string, any> = Object.fromEntries(data);
    b.component_ids = data.getAll('component_ids');
    b.incident_ids = data.getAll('incident_ids');
    return b;
}
export async function subscriptionData(db: Queryable, slug: string) {
    const p = await page_by_slug(db, slug);
    if (!p)
        throw new HttpError(404);
    const base = page_path(slug), context = await subscriptionContext(db, p[0]);
    return { shell: { slug, name: p[1], brand: p[2], dark: p[3], base, home: base || '/', subscribe: true, subscriptions: context }, context };
}
export async function subscriptionScreen(db: Queryable, slug: string, props: Record<string, any> = {}, status = 200) {
    const data = await subscriptionData(db, slug);
    const p = { name: data.shell.name };
    const content = render(SubscriptionScreen, { props: { ...data, ...props } });
    return text(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta name="referrer" content="same-origin"><title>Email updates · ${escape(p.name)}</title><link rel="stylesheet" href="/static/status.css"><link rel="stylesheet" href="/static/subscriptions.css">${content.head}</head><body>${content.body}<script type="module" src="/static/subscriptions.js"></script></body></html>`, status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-store', 'referrer-policy': 'same-origin' });
}
const escape = (value: string) => value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
// Lifecycle URLs carry capabilities: keep them out of cross-origin referrers, but
// not no-referrer, which makes browsers send `Origin: null` on these pages' own
// form POSTs and SvelteKit's CSRF gate then rejects confirm/unsubscribe/manage.
const pendingMessage = { status: 'pending', message: 'If the address can be subscribed, a confirmation email is on its way.' };
export async function subscribe(db: Queryable, request: Request): Promise<Response | null> {
    const url = new URL(request.url), path = url.pathname, method = request.method === 'HEAD' ? 'GET' : request.method;
    if (path === '/api/v1/subscribe') {
        if (method !== 'POST')
            return text('', 405, { allow: 'POST' });
        const b = await input(request);
        required(b.page, "page");
        required(b.email, "email");
        browserWrite(request);
        if (typeof b.page !== 'string' || typeof b.email !== 'string')
            throw new HttpError(400, 'Email and page are required.');
        const wantsJson = request.headers.get('accept')?.includes('application/json') ||
            mediaTypeOf(request.headers.get('content-type')) === 'application/json';
        try {
            await requestSubscription(db, b.page, b.email, b);
        }
        catch (e) {
            // Lost a deadlock (e.g. to a page delete): nothing was saved, send it again.
            if (retryable(e))
                return wantsJson
                    ? json({ message: 'Please try again.' }, 503, { 'retry-after': '1' })
                    : text('Please try again.', 503, { 'retry-after': '1', 'cache-control': 'no-store' });
            const status = e instanceof PreferenceError ? 400 : 500, message = e instanceof PreferenceError ? e.message : 'Subscribing failed. Please try again later.';
            return wantsJson ? json({ message }, status) : subscriptionScreen(db, b.page, { state: ['full', undefined].includes(b.mode) ? 'form' : b.mode, email: b.email, type: b.type, ids: b.component_ids,incidentId:b.incident_id, message }, status);
        }
        return wantsJson ? json(pendingMessage, 202, { 'cache-control': 'no-store' }) : subscriptionScreen(db, b.page, { state: 'sent', email: b.email,type:b.type,ids:b.component_ids??[],incidentId:b.incident_id }, 202);
    }
    const match = /^\/api\/v1\/subscribe\/(confirm|unsubscribe|manage)\/([^/]+)$/.exec(path);
    if (!match)
        return null;
    if (!['GET', 'POST'].includes(method))
        return text('', 405, { allow: 'GET,HEAD,POST' });
    const [, action, token] = match, session = subscriberSession(request);
    if (method === 'POST' && action !== 'unsubscribe')
        browserWrite(request);
    const bySession = action === 'manage' && token === 'session';
    const valid = bySession ? !!session : tokenWellFormed(action === 'confirm' ? 'confirm' : 'unsubscribe', token);
    if (!valid)
        return text('<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>Link not valid</title><link rel="stylesheet" href="/static/status.css"><main class="wrap main"><h1>Link not valid</h1><p>This link may have expired or already been used.</p><a href="/subscribe">Get a new link</a></main></html>', 404, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'same-origin' });
    const s = valid ? (await db.query(`SELECT s.*,p.slug FROM subscribers s JOIN pages p ON p.id=s.page_id WHERE ${bySession ? 's.id=$1 AND s.page_id=$2' : action === 'confirm' ? 's.confirm_token_hash=$1' : 's.unsubscribe_token_hash=$1'}`, bySession ? [session.id, session.page_id] : [tokenHash(token)])).rows[0] : null;
    const fallback = root_slug() ?? (await db.query('SELECT slug FROM pages ORDER BY created_at LIMIT 1')).rows[0]?.slug;
    if (!s) {
        const sessionSlug = action === 'confirm' && session?.confirm === tokenHash(token)
            ? (await db.query('SELECT slug FROM pages WHERE id=$1', [session.page_id])).rows[0]?.slug
            : undefined;
        // The session's page may have been deleted since (status-page#32).
        if (sessionSlug)
            return subscriptionScreen(db, sessionSlug, { state: 'already' }, method === 'POST' ? 404 : 200);
        return fallback ? subscriptionScreen(db, fallback, { state: 'expired' }, 404) : text('Link not valid', 404, { 'cache-control': 'no-store' });
    }
    if (action === 'confirm') {
        const pref = s.pending_subscription as Preference | null;
        const expired = !s.confirm_issued_at || Date.now() - new Date(s.confirm_issued_at).getTime() >= 72 * 3600000;
        const ended = pref?.incident_id && !(await db.query("SELECT id FROM incidents WHERE id=$1 AND page_id=$2 AND status<>'resolved' AND withdrawn_at IS NULL", [pref.incident_id, s.page_id])).rows.length;
        if (expired || ended)
            return subscriptionScreen(db, s.slug, { state: 'expired', ids: ended ? (await db.query('SELECT ic.component_id FROM incident_components ic JOIN components c ON c.id=ic.component_id AND c.page_id=ic.page_id WHERE ic.page_id=$1 AND ic.incident_id=$2 AND NOT c.public_hidden', [s.page_id, pref?.incident_id])).rows.map(c => c.component_id) : [], message: ended ? 'The incident was resolved before you confirmed, so there is nothing left to follow. Follow its services for future incidents.' : 'This link is older than 72 hours. Ask for a new confirmation email.' }, 404);
        if (method === 'GET')
            return subscriptionScreen(db, s.slug, { state: 'confirm', email: s.email, type: pref?.type ?? 'page', ids: pref?.component_ids ?? [], incidentId: pref?.incident_id });
        const confirmed = await confirmSubscription(db, token);
        if (!confirmed)
            return subscriptionScreen(db, s.slug, { state: 'expired' }, 404);
        const manageToken = url.searchParams.get('manage');
        const manageLink = manageToken && tokenWellFormed('unsubscribe', manageToken) && tokenHash(manageToken) === s.unsubscribe_token_hash ? '/api/v1/subscribe/manage/' + manageToken : sessionKey() ? '/api/v1/subscribe/manage/session' : null;
        const response = await subscriptionScreen(db, s.slug, { state: 'confirmed', type: pref?.type, ids:pref?.component_ids??[],incidentId:pref?.incident_id,email: s.email, manageLink });
        const key = sessionKey();
        if (key)
            response.headers.set('set-cookie', set_cookie(sign_value({ id: s.id, page_id: s.page_id, confirm: tokenHash(token), exp: Date.now() + 72 * 3600000 }, key), 72 * 3600, cookieName));
        return response;
    }
    if (action === 'unsubscribe') {
        if (method === 'GET' && s.state !== 'unsubscribed')
            return subscriptionScreen(db, s.slug, { state: 'unsubscribe', email: s.email });
        if (method === 'POST')
            await unsubscribe(db, token);
        return subscriptionScreen(db, s.slug, { state: 'unsubscribed', email: s.email });
    }
    if (s.state !== 'confirmed')
        return subscriptionScreen(db, s.slug, { state: s.state === 'unsubscribed' ? 'unsubscribed' : 'expired', email: s.email }, s.state === 'unsubscribed' ? 200 : 404);
    if (method === 'POST') {
        const b = await input(request);
        if (b.unsubscribe === '1') {
            await tx(db, async (q) => {
                await q.query("UPDATE subscribers SET state='unsubscribed',unsubscribed_at=now(),pending_subscription=NULL,confirm_token_hash=NULL WHERE id=$1", [s.id]);
                await q.query("UPDATE notification_outbox SET state='cancelled',cancelled_at=now(),cancelled_by='unsubscribe',locked_until=NULL,updated_at=now() WHERE subscriber_id=$1 AND state IN ('pending','failed')", [s.id]);
                await record(q, s.page_id, `subscriber:${s.id}`, 'unsubscribe', 'subscriber', s.id, { state: s.state }, { state: 'unsubscribed' });
            });
            return subscriptionScreen(db, s.slug, { state: 'unsubscribed', email: s.email });
        }
        await tx(db, async (q) => {
            await q.query('SELECT id FROM subscribers WHERE id=$1 FOR UPDATE', [s.id]);
            const componentIds = b.component_ids ?? [], incidentIds = b.incident_ids ?? [];
            if (!Array.isArray(componentIds) || componentIds.length > 200 || componentIds.some(id => !uuid(id)))
                throw new HttpError(400);
            if (!Array.isArray(incidentIds) || incidentIds.length > 200 || incidentIds.some(id => !uuid(id)))
                throw new HttpError(400);
            if (componentIds.length)
                await validatePreference(q, s.page_id, { type: 'components', component_ids: componentIds });
            if (incidentIds.length !== Number((await q.query('SELECT count(*) FROM incident_subscriptions WHERE subscriber_id=$1 AND page_id=$2 AND incident_id=ANY($3::uuid[])', [s.id, s.page_id, incidentIds])).rows[0].count))
                throw new HttpError(400);
            const before = { components: (await q.query('SELECT component_id FROM subscriptions WHERE subscriber_id=$1', [s.id])).rows, incidents: (await q.query('SELECT incident_id FROM incident_subscriptions WHERE subscriber_id=$1', [s.id])).rows };
            await q.query('DELETE FROM subscriptions WHERE subscriber_id=$1', [s.id]);
            const selected = b.whole_page === '1' ? [null, ...componentIds] : componentIds;
            if (selected.length)
                await q.query('INSERT INTO subscriptions(page_id,subscriber_id,component_id) SELECT $1,$2,unnest($3::uuid[]) ON CONFLICT DO NOTHING', [s.page_id, s.id, selected]);
            await q.query("DELETE FROM incident_subscriptions f USING incidents i WHERE f.incident_id=i.id AND f.page_id=i.page_id AND f.subscriber_id=$1 AND i.status<>'resolved' AND NOT(f.incident_id=ANY($2::uuid[]))", [s.id, incidentIds]);
            // Cancel queued mail no longer covered by any of the saved preferences.
            await q.query(`UPDATE notification_outbox o SET state='cancelled',cancelled_at=now(),cancelled_by='preferences',updated_at=now(),locked_until=NULL
     WHERE o.subscriber_id=$1 AND o.kind<>'verify' AND o.state IN ('pending','failed')
     AND NOT EXISTS(SELECT 1 FROM subscriptions sub JOIN notification_events e ON e.page_id=o.page_id AND e.kind=o.kind AND e.event_key=o.event_key WHERE sub.subscriber_id=$1 AND (sub.component_id IS NULL OR cardinality(e.component_ids)=0 OR sub.component_id=ANY(e.component_ids)))
     AND NOT(o.kind IN ('incident_updated','incident_resolved') AND EXISTS(SELECT 1 FROM incident_subscriptions f WHERE f.subscriber_id=$1 AND f.incident_id=o.event_id))`, [s.id]);
            await record(q, s.page_id, `subscriber:${s.id}`, 'preferences', 'subscriber', s.id, before, { whole_page: b.whole_page === '1', component_ids: componentIds, incident_ids: incidentIds });
        });
    }
    const prefs = (await db.query('SELECT component_id FROM subscriptions WHERE subscriber_id=$1 AND page_id=$2', [s.id, s.page_id])).rows;
    const follows = (await db.query("SELECT i.id,i.title,(f.ended_at IS NOT NULL OR i.status='resolved' OR i.withdrawn_at IS NOT NULL) AS ended FROM incident_subscriptions f JOIN incidents i ON i.id=f.incident_id AND i.page_id=f.page_id WHERE f.subscriber_id=$1 AND f.page_id=$2 ORDER BY i.started_at DESC", [s.id, s.page_id])).rows;
    return subscriptionScreen(db, s.slug, { state: 'manage', email: s.email, token, session: bySession, message: method === 'POST' ? 'Changes saved' : '', manage: { page: prefs.some(p => !p.component_id), components: prefs.filter(p => p.component_id).map(p => p.component_id), incidents: follows } });
}
