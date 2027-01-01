import { beforeAll, afterAll, describe, it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { harness, enabled, scalar, checkContract } from './support';
import { subscribe } from '../../src/lib/server/subscribe';
import { forecastHistory, FORECAST_SQL } from '@status-page/core/subscriptions';
import { forecast } from '@status-page/core/forecast';
import { enqueueEvent, type EventKind } from '@status-page/core/notify';
import { run_migrations, revert_migrations } from '@status-page/core/migrate';
import { Sink, capability, KEY } from '../../../service/test/support';
import { Dispatcher } from '../../../service/src/dispatch';
import { fromLookup } from '../../../service/src/config';
describe.skipIf(!enabled)('issue 32 subscription types, PostgreSQL and loopback SMTP', () => {
    const h = harness();
    let sink: Sink, worker: Dispatcher;
    beforeAll(async () => { sink = new Sink(); const port = await sink.start(); const env: Record<string, string> = { STATUS_PAGE_PUBLIC_URL: 'https://status.example', STATUS_PAGE_MAIL_FROM: 'Status <status@example.test>', STATUS_PAGE_SMTP_HOST: '127.0.0.1', STATUS_PAGE_SMTP_PORT: String(port), STATUS_PAGE_SMTP_TLS: 'none', STATUS_PAGE_SUBSCRIBER_TOKEN_KEY_ENV: 'TEST_KEY', TEST_KEY: KEY, STATUS_PAGE_MAIL_TEST_MODE: '1' }; worker = new Dispatcher(h.db(), fromLookup(k => env[k])); });
    afterAll(async () => { worker?.mail?.mailer.close(); await sink?.close(); });
    const call = async (path: string, method = 'GET', value?: unknown, headers: Record<string, string> = {}) => {
        const response = (await subscribe(h.db(), new Request('https://status.example' + path, { method, headers: { ...(value === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, ...(value === undefined ? {} : { body: JSON.stringify(value) }) })))!;
        await checkContract(method, path, response, value);
        return response;
    };
    async function activate(slug: string, email: string, pref: Record<string, unknown>) {
        expect((await call('/api/v1/subscribe', 'POST', { page: slug, email, ...pref })).status).toBe(202);
        expect((await worker.runOnce()).sent).toBeGreaterThan(0);
        const raw = sink.messages.findLast(m => m.to === email)!.raw, c = capability(raw, 'spc_'), u = capability(raw, 'spu_');
        expect(raw.replace(/=\r\n/g, '')).toContain(`/api/v1/subscribe/manage/${u}`);
        const before = await scalar(h.db(), 'SELECT state FROM subscribers WHERE email=$1', [email]);
        expect((await call('/api/v1/subscribe/confirm/' + c)).status).toBe(200);
        expect(await scalar(h.db(), 'SELECT state FROM subscribers WHERE email=$1', [email])).toBe(before);
        const confirmed = await call('/api/v1/subscribe/confirm/' + c, 'POST');
        expect(confirmed.status).toBe(200);
        return { id: await scalar(h.db(), 'SELECT id FROM subscribers WHERE email=$1', [email]), c, u, cookie: confirmed.headers.get('set-cookie')!.split(';')[0] };
    }
    const event = (page_id: string, event_id: string, kind: EventKind, component_ids: string[], key = randomUUID()) => enqueueEvent(h.db(), { page_id, event_id, kind, component_ids, event_key: key, payload: { page_name: 'Synthetic', title: 'Synthetic' } });
    const incident = async (pageId: string, ids: string[]) => (await (await h.call(`/api/v1/pages/${pageId}/incidents`, 'POST', { title: 'Synthetic incident', body: 'Investigating', component_ids: ids })).json()).id as string;
    it.each(['page', 'components', 'incident'])('%s subscribe → confirm → matching notices → manage → unsubscribe', async (type) => {
        const p = await h.page(), a = await h.component(p.id, 'API'), b = await h.component(p.id, 'Database'), i = await incident(p.id, [a]);
        const s = await activate(p.slug, `${type}@example.test`, { type, component_ids: type === 'components' ? [a] : [], ...(type === 'incident' ? { incident_id: i } : {}) });
        expect((await h.call(`/api/v1/incidents/${i}/updates`,'POST',{status:'identified',body:'Synthetic update'})).status).toBe(201);
        expect(Number(await scalar(h.db(),"SELECT count(*) FROM notification_outbox WHERE subscriber_id=$1 AND event_id=$2 AND kind='incident_updated'",[s.id,i]))).toBe(1);
        expect(await event(p.id, randomUUID(), 'incident_updated', [b])).toBe(type === 'page' ? 1 : 0);
        const maintenance=await h.call(`/api/v1/pages/${p.id}/maintenances`,'POST',{title:'Synthetic maintenance',component_ids:[a],scheduled_start:new Date(Date.now()+3600000).toISOString(),scheduled_end:new Date(Date.now()+7200000).toISOString()});
        expect(maintenance.status).toBe(201);
        const maintenanceId=(await maintenance.json()).id;
        expect(Number(await scalar(h.db(),"SELECT count(*) FROM notification_outbox WHERE subscriber_id=$1 AND event_id=$2 AND kind='maintenance_scheduled'",[s.id,maintenanceId]))).toBe(type === 'incident' ? 0 : 1);
        expect(await event(p.id, randomUUID(), 'incident_created', [a])).toBe(type === 'incident' ? 0 : 1);
        const addedLater=await h.component(p.id,'Added later');
        expect(await event(p.id,randomUUID(),'incident_created',[addedLater])).toBe(type==='page'?1:0);
        const other = await h.page();
        expect(await event(other.id, i, 'incident_updated', [a])).toBe(0);
        const manage = '/api/v1/subscribe/manage/' + s.u;
        expect(await (await call(manage)).text()).toContain(type === 'incident' ? 'Synthetic incident' : 'API');
        expect((await call('/api/v1/subscribe/manage/session', 'GET', undefined, { cookie: s.cookie })).status).toBe(200);
        const saved = await call(manage, 'POST', { component_ids: [b], incident_ids: [] });
        expect(saved.status).toBe(200);
        expect(await saved.text()).toContain('Changes saved');
        expect(await event(p.id, i, 'incident_updated', [a])).toBe(0);
        expect(await event(p.id, randomUUID(), 'maintenance_scheduled', [b])).toBe(1);
        expect((await call('/api/v1/subscribe/unsubscribe/' + s.u)).status).toBe(200);
        expect(await scalar(h.db(), 'SELECT state FROM subscribers WHERE id=$1', [s.id])).toBe('confirmed');
        for (let x = 0; x < 2; x++)
            expect((await call('/api/v1/subscribe/unsubscribe/' + s.u, 'POST')).status).toBe(200);
        expect(await event(p.id, i, 'incident_updated', [b])).toBe(0);
        expect(Number(await scalar(h.db(), "SELECT count(*) FROM notification_outbox WHERE subscriber_id=$1 AND state='pending'", [s.id]))).toBe(0);
        expect(Number(await scalar(h.db(), "SELECT count(*) FROM audit_log WHERE entity_id=$1 AND action='unsubscribe'", [s.id]))).toBe(1);
    });
    it('adds all types only after proof, deduplicates overlaps and ends a follow after resolution', async () => {
        const p = await h.page(), a = await h.component(p.id), i = await incident(p.id, [a]), email = 'combined@example.test';
        const s = await activate(p.slug, email, { type: 'components', component_ids: [a] });
        for (const pref of [{ type: 'page' }, { type: 'incident', incident_id: i }]) {
            await h.db().query("UPDATE subscribers SET confirm_issued_at=now()-interval '11 minutes' WHERE id=$1", [s.id]);
            await call('/api/v1/subscribe', 'POST', { page: p.slug, email, ...pref });
            expect(Number(await scalar(h.db(), pref.type === 'page' ? 'SELECT count(*) FROM subscriptions WHERE subscriber_id=$1 AND component_id IS NULL' : 'SELECT count(*) FROM incident_subscriptions WHERE subscriber_id=$1', [s.id]))).toBe(0);
            await worker.runOnce();
            const c = capability(sink.messages.findLast(m => m.to === email)!.raw, 'spc_');
            expect((await call('/api/v1/subscribe/confirm/' + c, 'POST')).status).toBe(200);
        }
        expect(Number(await scalar(h.db(), 'SELECT count(*) FROM subscriptions WHERE subscriber_id=$1', [s.id]))).toBe(2);
        expect(Number(await scalar(h.db(), 'SELECT count(*) FROM incident_subscriptions WHERE subscriber_id=$1', [s.id]))).toBe(1);
        const key = randomUUID();
        expect(await event(p.id, i, 'incident_updated', [a], key)).toBe(1);
        expect(await event(p.id, i, 'incident_updated', [a], key)).toBe(0);
        expect(Number(await scalar(h.db(), 'SELECT count(*) FROM notification_outbox WHERE subscriber_id=$1 AND event_key=$2', [s.id, key]))).toBe(1);
        const html = await (await call('/api/v1/subscribe/manage/' + s.u)).text();
        expect(html).toContain('Synthetic incident');
        expect(html).toContain('Everything, including services added later');
        await call('/api/v1/subscribe/manage/' + s.u, 'POST', { component_ids: [], incident_ids: [i] });
        expect((await h.call(`/api/v1/incidents/${i}/updates`,'POST',{status:'resolved',body:'Recovered'})).status).toBe(201);
        expect(Number(await scalar(h.db(),"SELECT count(*) FROM notification_outbox WHERE subscriber_id=$1 AND event_id=$2 AND kind='incident_resolved'",[s.id,i]))).toBe(1);
        expect(await event(p.id, i, 'incident_updated', [a])).toBe(0);
    });
    it('does not enumerate pending, verified or unsubscribed addresses, and rejects cross-origin writes', async () => {
        const p = await h.page(), a = await h.component(p.id), s = await activate(p.slug, 'known@example.test', { type: 'page' }), responses = [];
        for (const email of ['new@example.test', 'known@example.test', 'new@example.test']) {
            const r = await call('/api/v1/subscribe', 'POST', { page: p.slug, email, type: 'components', component_ids: [a] });
            responses.push({ status: r.status, body: await r.json() });
        }
        expect(responses[0]).toEqual(responses[1]);
        expect(responses[1]).toEqual(responses[2]);
        expect(await scalar(h.db(), 'SELECT pending_subscription FROM subscribers WHERE id=$1', [s.id])).toBeNull();
        await call('/api/v1/subscribe/unsubscribe/' + s.u, 'POST');
        const r = await call('/api/v1/subscribe', 'POST', { page: p.slug, email: 'known@example.test' });
        expect({ status: r.status, body: await r.json() }).toEqual(responses[0]);
        for (const path of ['/api/v1/subscribe', '/api/v1/subscribe/manage/' + s.u])
            await expect(call(path, 'POST', { page: p.slug, email: 'new@example.test' }, { origin: 'https://evil.test' })).rejects.toMatchObject({ status: 403 });
    });
    it('rejects cross-page or empty scopes, invalid email, expired proof, and confirmation after resolution', async () => {
        const p = await h.page(), other = await h.page(), c = await h.component(other.id), i = await incident(other.id, []);
        for (const pref of [{ type: 'components', component_ids: [c] }, { type: 'incident', incident_id: i }, { type: 'components', component_ids: [] }, { type: 'incident', incident_id: 'bad' }])
            expect((await call('/api/v1/subscribe', 'POST', { page: p.slug, email: 'bad@example.test', ...pref })).status).toBe(400);
        expect((await call('/api/v1/subscribe', 'POST', { page: p.slug, email: 'bad@localhost' })).status).toBe(400);
        const own = await incident(p.id, []);
        await call('/api/v1/subscribe', 'POST', { page: p.slug, email: 'late@example.test', type: 'incident', incident_id: own });
        await worker.runOnce();
        const token = capability(sink.messages.findLast(m => m.to === 'late@example.test')!.raw, 'spc_');
        await h.db().query("UPDATE incidents SET status='resolved',resolved_at=now() WHERE id=$1", [own]);
        expect((await call('/api/v1/subscribe/confirm/' + token, 'POST')).status).toBe(404);
        expect(await scalar(h.db(), "SELECT state FROM subscribers WHERE email='late@example.test'")).toBe('pending');
        await h.db().query("UPDATE subscribers SET confirm_issued_at=now()-interval '73 hours' WHERE email='late@example.test'");
        expect((await call('/api/v1/subscribe/confirm/' + token)).status).toBe(404);
    });
    it('counts seeded imported timelines and notices once across components; excludes old/future/other-page history; EXPLAIN', async () => {
        const p = await h.page(), a = await h.component(p.id, 'A'), b = await h.component(p.id, 'B'), other = await h.page();
        const i = (await h.db().query("INSERT INTO incidents(page_id,title,created_at) VALUES($1,'History',now()-interval '40 days') RETURNING id", [p.id])).rows[0].id;
        await h.db().query('INSERT INTO incident_components(page_id,incident_id,component_id) VALUES($1,$2,$3),($1,$2,$4)', [p.id, i, a, b]);
        for (const [index, status] of ['investigating', 'identified', 'resolved'].entries())
            await h.db().query("INSERT INTO incident_updates(page_id,incident_id,status,body,created_at) VALUES($1,$2,$3,'History',now()-interval '40 days'+$4::integer*interval '1 hour')", [p.id, i, status, index]);
        const m = (await h.db().query("INSERT INTO maintenances(page_id,title,scheduled_start,scheduled_end,created_at) VALUES($1,'History',now(),now()+interval '1 hour',now()-interval '20 days') RETURNING id", [p.id])).rows[0].id;
        await h.db().query('INSERT INTO maintenance_components(page_id,maintenance_id,component_id) VALUES($1,$2,$3)', [p.id, m, a]);
        await event(p.id, m, 'maintenance_started', [a]);
        await event(p.id, m, 'maintenance_completed', [a]);
        await h.db().query("INSERT INTO notification_events(page_id,kind,event_key,event_id,component_ids,created_at) VALUES($1,'incident_created','old',$2,$3,now()-interval '91 days'),($1,'incident_created','future',$2,$3,now()+interval '1 day'),($4,'incident_created','foreign',$2,$3,now())", [p.id, i, [a], other.id]);
        // Rows carry microsecond now(); a JS Date of the same millisecond would truncate
        // below them, so read the window a second later. Future rows stay a day out.
        const events = await forecastHistory(h.db(), p.id, new Date(Date.now() + 1000));
        expect(forecast(events, null).total).toBe(6);
        expect(forecast(events, null).monthly).toBe(2);
        expect(forecast(events, [a, b]).total).toBe(6);
        expect(forecast(events, [b]).total).toBe(3);
        expect(forecast(events, []).total).toBe(0);
        expect(forecast(events, [a]).weeks.reduce((a, b) => a + b, 0)).toBe(6);
        const plan = (await h.db().query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ' + FORECAST_SQL, [p.id, new Date()])).rows[0]['QUERY PLAN'];
        expect(plan[0]['Execution Time']).toBeLessThan(1000);
    });
    it('0015 populated down/up archives preferences, backfills notices, and enforces page foreign keys', async () => {
        const p = await h.page(), other = await h.page(), a = await h.component(p.id), i = await incident(p.id, [a]), s = await activate(p.slug, 'migration@example.test', { type: 'incident', incident_id: i });
        await expect(h.db().query('INSERT INTO incident_subscriptions(page_id,subscriber_id,incident_id) VALUES($1,$2,$3)', [p.id, s.id, await incident(other.id, [])])).rejects.toMatchObject({ code: '23503' });
        await revert_migrations(h.db(), 13);
        try {
            expect(await scalar(h.db(), "SELECT to_regclass('incident_subscriptions')")).toBeNull();
            expect(Number(await scalar(h.db(), "SELECT count(*) FROM audit_log WHERE actor='migration:0015-down' AND entity_id=$1", [s.id]))).toBe(1);
            expect(await scalar(h.db(), 'SELECT state FROM subscribers WHERE id=$1', [s.id])).toBe('confirmed');
        }
        finally {
            await run_migrations(h.db());
        }
        expect(await scalar(h.db(), "SELECT count(*)::int FROM notification_events WHERE page_id=$1 AND kind='incident_created'", [p.id])).toBe(1);
    });
    it('resubscription replaces old scopes only after a new double opt-in', async () => {
        const p=await h.page(),a=await h.component(p.id,'A'),b=await h.component(p.id,'B');
        const s=await activate(p.slug,'returning@example.test',{type:'page'});
        await call('/api/v1/subscribe/unsubscribe/'+s.u,'POST');
        await h.db().query("UPDATE subscribers SET confirm_issued_at=now()-interval '11 minutes' WHERE id=$1",[s.id]);
        await activate(p.slug,'returning@example.test',{type:'components',component_ids:[b]});
        expect(await event(p.id,randomUUID(),'incident_created',[a])).toBe(0);
        expect(await event(p.id,randomUUID(),'incident_created',[b])).toBe(1);
        expect(Number(await scalar(h.db(),'SELECT count(*) FROM subscriptions WHERE subscriber_id=$1 AND component_id IS NULL',[s.id]))).toBe(0);
    });
    it('confirmation carries a signed manage capability without web session cookies', async () => {
        const p=await h.page();
        await call('/api/v1/subscribe','POST',{page:p.slug,email:'capability@example.test',type:'page'});
        await worker.runOnce();
        const raw=sink.messages.findLast(m=>m.to==='capability@example.test')!.raw;
        const c=capability(raw,'spc_'),u=capability(raw,'spu_');
        expect(raw.replace(/=\r\n/g,'').replaceAll('=3D','=')).toContain('?manage='+u);
        const old=process.env.STATUS_PAGE_SESSION_KEY;
        vi.stubEnv('STATUS_PAGE_SESSION_KEY','');
        try {
            const response=await call('/api/v1/subscribe/confirm/'+c+'?manage='+u,'POST');
            expect(response.status).toBe(200);
            expect(await response.text()).toContain('/api/v1/subscribe/manage/'+u);
            expect(response.headers.has('set-cookie')).toBe(false);
            expect((await call('/api/v1/subscribe/manage/'+u)).status).toBe(200);
        } finally { vi.stubEnv('STATUS_PAGE_SESSION_KEY',old); }
    });
    it('native HTML posts work without JS; errors retain the form', async () => {
        const p = await h.page(), c = await h.component(p.id), form = (email: string) => new Request('https://status.example/api/v1/subscribe', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://status.example' }, body: new URLSearchParams({ page: p.slug, email, type: 'components', component_ids: c, mode: 'full' }) });
        const good = (await subscribe(h.db(), form('native@example.test')))!;
        expect(good.status).toBe(202);
        expect(await good.text()).toContain('Check your inbox');
        const invalid = (await subscribe(h.db(), form('not-email')))!;
        expect(invalid.status).toBe(400);
        const html = await invalid.text();
        expect(html).toContain('That email address does not look valid');
        expect(html).toContain('name="component_ids"');
        expect(html).toContain('name="email"');
        const id=await incident(p.id,[c]);
        const failedFollow=(await subscribe(h.db(),new Request('https://status.example/api/v1/subscribe',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({page:p.slug,email:'bad@localhost',type:'incident',incident_id:id,mode:'incident'})})))!;
        expect(failedFollow.status).toBe(400);
        const followHtml=await failedFollow.text();
        expect(followHtml).toContain('name="incident_id"');
        expect(followHtml).toContain(id);
        expect(followHtml).toContain('This incident');
    });
    it('accepts uppercase incident UUIDs like component_ids and rejects non-UUID 36-char strings as invalid', async () => {
        const p = await h.page(), id = await incident(p.id, []);
        const upper = await call('/api/v1/subscribe', 'POST', {
            page: p.slug, email: 'upper@example.test', type: 'incident', incident_id: id.toUpperCase(),
        });
        expect(upper.status).toBe(202);
        const dashes = await call('/api/v1/subscribe', 'POST', {
            page: p.slug, email: 'dashes@example.test', type: 'incident', incident_id: '-'.repeat(36),
        });
        expect(dashes.status).toBe(400);
        expect((await dashes.json()).message).toBe('Invalid incident.');
    });
});
