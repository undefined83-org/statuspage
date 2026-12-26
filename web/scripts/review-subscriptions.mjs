/**
 * Synthetic review fixture and capture matrix for issue 32.
 * From repo root, after npm run build --workspace=web:
 * STATUS_PAGE_TEST_DATABASE_URL=postgres://postgres@127.0.0.1:55487/postgres \
 *   node --experimental-strip-types web/scripts/review-subscriptions.mjs
 * Optional: --no-browser validates fixture/SSR/EXPLAIN without launching Chromium.
 * Optional: PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/path/to/chrome
 * Writes only to REVIEW_SUBSCRIPTIONS_OUT or /tmp/status-page-32-review.
 * Creates and drops its own database. Never connects to application/production DBs.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createPool } from '../../core/src/db.ts';
import { run_migrations } from '../../core/src/migrate.ts';
import { FORECAST_SQL, forecastHistory } from '../../core/src/subscriptions.ts';
import { forecast } from '../../core/src/forecast.ts';
import { tokenHash } from '../../core/src/notify.ts';
import * as tokens from '../../service/src/token.ts';
import { chromium } from '@playwright/test';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const base = process.env.STATUS_PAGE_TEST_DATABASE_URL;
if (!base)
    throw new Error('Set STATUS_PAGE_TEST_DATABASE_URL to disposable loopback PostgreSQL 16.');
const source = new URL(base);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(source.hostname))
    throw new Error('Only loopback PostgreSQL is permitted.');
const out = resolve(process.env.REVIEW_SUBSCRIPTIONS_OUT ?? '/tmp/status-page-32-review');
const control = createPool(base), name = 'review_32_' + randomUUID().replaceAll('-', ''), key = 'synthetic-subscription-review-key-only';
let db, server, browser;
const report = { database: name, synthetic: true, mailSent: 0, states: [], browserErrors: [] };
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function reservePort() { const s = createServer(); s.listen(0, '127.0.0.1'); await once(s, 'listening'); const port = s.address().port; await new Promise(r => s.close(r)); return port; }
try {
    if (Math.floor(Number((await control.query('SHOW server_version_num')).rows[0].server_version_num) / 10000) !== 16)
        throw new Error('PostgreSQL 16 is required.');
    await control.query(`CREATE DATABASE ${name}`);
    source.pathname = '/' + name;
    db = createPool(source.href);
    await run_migrations(db);
    await mkdir(out, { recursive: true });
    const p = (await db.query(`INSERT INTO pages(slug,name,branding) VALUES('synthetic','Synthetic Status', '{"brand":"#2f6fdb","dark":true}') RETURNING id`)).rows[0].id;
    const groups = [['Apps', 'Paste', 'Landing', 'Cloud Prices', 'Media'], ['Infra', 'GitLab', 'Container Registry', 'Build runners', 'Grafana'], ['Cluster', 'Control Plane 1', 'Worker 1', 'Worker 2', 'Storage 1'], ['AI', 'NextAO', 'Upstream AI']];
    const ids = [];
    let position = 0;
    for (const [group, ...names] of groups) {
        const g = (await db.query('INSERT INTO component_groups(page_id,name,position) VALUES($1,$2,$3) RETURNING id', [p, group, position++])).rows[0].id;
        for (const component of names) {
            ids.push((await db.query("INSERT INTO components(page_id,group_id,name,status,position,description) VALUES($1,$2,$3,$4,$5,'Synthetic review data') RETURNING id", [p, g, component, ['GitLab', 'Build runners', 'Cloud Prices', 'NextAO'].includes(component) ? 'degraded' : 'operational', position++])).rows[0].id);
        }
    }
    const inc = [];
    for (const [title, affected] of [['Build and deployment checks are delayed', [ids[4], ids[6]]], ['Price refresh is running behind', [ids[2]]], ['Some agent chats load slowly', [ids[12]]]]) {
        const id = (await db.query("INSERT INTO incidents(page_id,title,status,impact,started_at) VALUES($1,$2,'identified','minor',now()-interval '30 minutes') RETURNING id", [p, title])).rows[0].id;
        inc.push(id);
        await db.query('INSERT INTO incident_components(page_id,incident_id,component_id) SELECT $1,$2,unnest($3::uuid[])', [p, id, affected]);
        await db.query("INSERT INTO incident_updates(page_id,incident_id,status,body,created_at) VALUES($1,$2,'investigating','We are investigating a synthetic delay.',now()-interval '30 minutes'),($1,$2,'identified','The cause is identified. Extra capacity is being added.',now()-interval '10 minutes')", [p, id]);
    }
    // Recorded synthetic history, including opening updates, updates, resolutions,
    // overlapping services and maintenance notices. No external mail transport.
    for (let i = 0; i < 28; i++) {
        const days = 2 + (i * 7) % 88, at = new Date(Date.now() - days * 86400000), affected = [ids[i % ids.length], ids[(i + 3) % ids.length]];
        const id = (await db.query("INSERT INTO incidents(page_id,title,status,resolved_at,created_at,started_at) VALUES($1,$2,'resolved',$3::timestamptz+interval '1 hour',$3,$3) RETURNING id", [p, 'Synthetic past incident ' + i, at])).rows[0].id;
        await db.query('INSERT INTO incident_components(page_id,incident_id,component_id) SELECT $1,$2,unnest($3::uuid[])', [p, id, affected]);
        await db.query("INSERT INTO incident_updates(page_id,incident_id,status,body,created_at) VALUES($1,$2,'investigating','Synthetic opening',$3),($1,$2,'identified','Synthetic update',$3::timestamptz+interval '20 minutes'),($1,$2,'resolved','Synthetic recovery',$3::timestamptz+interval '1 hour')", [p, id, at]);
    }
    for (let i = 0; i < 8; i++) {
        const at = new Date(Date.now() - (i * 10 + 1) * 86400000);
        const m = (await db.query("INSERT INTO maintenances(page_id,title,status,created_at,scheduled_start,scheduled_end) VALUES($1,'Synthetic maintenance','completed',$2,$2,$2::timestamptz+interval '1 hour') RETURNING id", [p, at])).rows[0].id;
        await db.query('INSERT INTO maintenance_components(page_id,maintenance_id,component_id) VALUES($1,$2,$3)', [p, m, ids[i % ids.length]]);
        for (const kind of ['maintenance_started', 'maintenance_completed'])
            await db.query('INSERT INTO notification_events(page_id,kind,event_key,event_id,component_ids,created_at) VALUES($1,$2,$3,$4,$5,$6)', [p, kind, m, m, [ids[i % ids.length]], at]);
    }
    async function subscriber(label, state = 'confirmed', pref = null, expired = false) { const id = randomUUID(), c = tokens.confirm(key, id, label), u = tokens.unsubscribe(key, id); await db.query(`INSERT INTO subscribers(id,page_id,email,state,verified_at,confirm_issued_at,confirm_token_hash,unsubscribe_token_hash,pending_subscription) VALUES($1,$2,$3,$4,CASE WHEN $4='confirmed' THEN now() END,now()-$5::interval,$6,$7,$8)`, [id, p, label + '@example.test', state, expired ? '73 hours' : '1 minute', tokenHash(c), tokenHash(u), pref]); return { id, c, u }; }
    const valid = await subscriber('confirm', 'pending', { type: 'components', component_ids: [ids[0], ids[2], ids[4]] });
    const expired = await subscriber('expired', 'pending', { type: 'page', component_ids: [] }, true);
    const follow = await subscriber('follow', 'pending', { type: 'incident', incident_id: inc[0], component_ids: [] });
    const manage = await subscriber('manage');
    await db.query('INSERT INTO subscriptions(page_id,subscriber_id,component_id) SELECT $1,$2,unnest($3::uuid[])', [p, manage.id, [null, ids[0], ids[4], ids[6]]]);
    await db.query('INSERT INTO incident_subscriptions(page_id,subscriber_id,incident_id) SELECT $1,$2,unnest($3::uuid[])', [p, manage.id, inc.slice(0, 2)]);
    const history = await forecastHistory(db, p);
    report.forecast = forecast(history, null);
    report.explain = (await db.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ' + FORECAST_SQL, [p, new Date()])).rows[0]['QUERY PLAN'];
    const port = await reservePort(), origin = 'http://127.0.0.1:' + port;
    server = spawn(process.execPath, ['build/index-http.js'], { cwd: join(root, 'web'), env: { ...process.env, DATABASE_URL: source.href, HOST: '127.0.0.1', PORT: String(port), ORIGIN: origin, STATUS_PAGE_PUBLIC_URL: origin, STATUS_PAGE_ROOT_SLUG: 'synthetic', STATUS_PAGE_PUBLIC_SUBSCRIBE: '1', STATUS_PAGE_SESSION_KEY: '03'.repeat(32), PUBLIC_STATIC_DIR: join(root, 'public/static') }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    server.stderr.on('data', data => stderr += data);
    await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('HTTP startup timeout: ' + stderr)), 10000); server.stdout.on('data', data => { if (String(data).includes('listening')) {
        clearTimeout(timer);
        resolve();
    } }); server.once('exit', () => reject(new Error(stderr))); });
    const lifecycle = (action, token) => `/api/v1/subscribe/${action}/${token}`;
    const matrix = [
        ['page', '/'], ['watch-all', '/?watch=all#uptime'], ['watch-pick', '/?watch=pick&component_ids=' + ids[0] + '&component_ids=' + ids[4] + '&component_ids=' + ids[6] + '#uptime'],
        ['follow-open', '/incidents/' + inc[0]], ['follow-services', '/incidents/' + inc[0]],
        ['sheet', '/'], ['sheet-pick', '/'], ['sheet-sent', '/'],
        ['form', '/subscribe'], ['form-pick', '/subscribe?type=components&component_ids=' + ids[0] + '&component_ids=' + ids[2] + '&component_ids=' + ids[4]],
        ['sent', '/subscribe'], ['error-invalid', '/subscribe'], ['error-rate', '/subscribe'], ['error-server', '/subscribe'],
        ['confirm-valid', lifecycle('confirm', valid.c)], ['confirm-done', lifecycle('confirm', valid.c)], ['confirm-already', lifecycle('confirm', valid.c)], ['confirm-expired', lifecycle('confirm', expired.c)],
        ['follow-confirm', lifecycle('confirm', follow.c)], ['follow-confirm-done', lifecycle('confirm', follow.c)],
        ['manage', lifecycle('manage', manage.u)], ['manage-saved', lifecycle('manage', manage.u)], ['unsubscribed', lifecycle('unsubscribe', manage.u)],
    ];
    if (process.argv.includes('--no-browser')) {
        let nextProof = 0;
        for (const [state, path] of matrix) {
            if (path.includes('/subscribe/confirm/')) {
                await sleep(Math.max(0, nextProof - Date.now()));
                nextProof = Date.now() + 13000;
            }
            const response = await fetch(origin + path), html = await response.text();
            if (!html.includes('<html') || response.status >= 500)
                throw new Error(`${state}: HTTP ${response.status}: ${html.slice(0, 200)} ${stderr}`);
            report.states.push({ state, path, status: response.status, ssr: true, interactiveStateExercised: false });
            await sleep(550);
        }
    }
    else {
        browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {}) });
        // One context retains the asset cache. Pace all actual HTTP requests, including
        // assets, at under 2/s and verification/subscribe requests at under 5/min.
        const context = await browser.newContext({ deviceScaleFactor: 2 });
        let next = 0, nextSubscriber = 0;
        const assets = new Map();
        await context.route('**/*', async (route) => { const request = route.request(); if (!request.url().startsWith(origin))
            throw new Error('Unexpected external request: ' + request.url()); const asset = request.method() === 'GET' && /\/(?:static|_pub)\//.test(new URL(request.url()).pathname); if (asset && assets.has(request.url()))
            return route.fulfill(assets.get(request.url())); const isSubscriber = /\/api\/v1\/subscribe(?:$|\/confirm\/)/.test(new URL(request.url()).pathname); const at = Math.max(Date.now(), next, isSubscriber ? nextSubscriber : 0); next = at + 550; if (isSubscriber)
            nextSubscriber = at + 13000; await sleep(Math.max(0, at - Date.now())); if (asset) {
            const response = await route.fetch(), cached = { status: response.status(), headers: response.headers(), body: await response.body() };
            assets.set(request.url(), cached);
            await route.fulfill(cached);
        }
        else
            await route.continue(); });
        const page = await context.newPage();
        page.on('pageerror', error => report.browserErrors.push(String(error)));
        async function email(value) { await page.locator('input[name=email]:visible').last().fill(value); }
        async function submit() { await page.locator('form:has(input[name=email]) button[type=submit]:visible').last().click(); }
        for (const width of [390, 1440]) {
            await page.setViewportSize({ width, height: 900 });
            await context.clearCookies();
            // Restore fixtures consumed by the preceding viewport, without changing tokens.
            for (const s of [valid, follow])
                await db.query("UPDATE subscribers SET state='pending',verified_at=NULL,confirm_token_hash=$2,pending_subscription=$3 WHERE id=$1", [s.id, tokenHash(s.c), s === valid ? { type: 'components', component_ids: [ids[0], ids[2], ids[4]] } : { type: 'incident', incident_id: inc[0], component_ids: [] }]);
            await db.query("UPDATE subscribers SET state='confirmed',unsubscribed_at=NULL WHERE id=$1", [manage.id]);
            await db.query('INSERT INTO subscriptions(page_id,subscriber_id,component_id) VALUES($1,$2,NULL) ON CONFLICT DO NOTHING', [p, manage.id]);
            for (const [state, path] of matrix) {
                const errors = state.startsWith('error-');
                if (errors && state !== 'error-invalid')
                    await page.route('**/api/v1/subscribe', route => route.fulfill({ status: state === 'error-rate' ? 429 : 500, contentType: 'application/json', body: JSON.stringify({ message: 'Subscribing failed. Please try again later.' }) }));
                await page.goto(origin + path);
                await page.locator('.site-header').waitFor();
                if (['sheet', 'sheet-pick', 'sheet-sent'].includes(state)) {
                    await page.locator('.subscribe-btn:visible,.subscribe-icon:visible').first().click();
                    await page.locator('dialog[open]').waitFor();
                    if (state === 'sheet-pick') {
                        await page.locator('dialog input[type=radio][value=components]').check();
                        for (const id of [ids[0], ids[2], ids[4]])
                            await page.locator(`dialog label:has(input[name=component_ids][value="${id}"])`).click();
                    }
                    if (state === 'sheet-sent') {
                        await email('sheet-' + width + '@example.test');
                        await submit();
                        await page.getByRole('heading', { name: 'Check your inbox' }).waitFor();
                    }
                }
                if (state === 'follow-services')
                    await page.locator('.sub-scope input[value=components]').check();
                if (state === 'sent' || errors) {
                    await email(state === 'error-invalid' ? 'invalid@localhost' : state + '-' + width + '@example.test');
                    await submit();
                    await page.locator(errors ? '.sub-error' : '.sub-sent').waitFor();
                }
                if (['confirm-done', 'follow-confirm-done'].includes(state)) {
                    await page.locator('.sub-lifecycle form button').click();
                    await page.getByRole('link', { name: 'Manage emails', exact: true }).first().waitFor().catch(async e => { await page.screenshot({ path: join(out, `FAIL-${state}-${width}.png`), fullPage: true }); await writeFile(join(out, `FAIL-${state}-${width}.html`), await page.content()); throw e; });
                }
                if (state === 'manage-saved') {
                    await page.locator('input[name=whole_page]').uncheck();
                    await page.locator('.sub-manage-status').filter({ hasText: 'Changes saved' }).waitFor();
                }
                if (state === 'unsubscribed') {
                    await page.locator('.sub-lifecycle form button').click();
                    await page.getByRole('heading', { name: 'Unsubscribed', exact: true }).waitFor();
                }
                if(state==='confirm-already')await page.getByRole('heading',{name:'Already confirmed',exact:true}).waitFor();
                await page.evaluate(() => document.fonts.ready);
                await page.screenshot({ path: join(out, `${state}-${width}.png`), fullPage: true });
                report.states.push({ state, path, width, file: `${state}-${width}.png` });
                if (errors && state !== 'error-invalid')
                    await page.unroute('**/api/v1/subscribe');
            }
        }
        if (report.browserErrors.length)
            throw new Error('Browser errors: ' + report.browserErrors.join('\n'));
        await context.close();
    }
    await writeFile(join(out, 'manifest.json'), JSON.stringify(report, null, 2));
    console.log(`Reviewed ${report.states.length} states. Artifacts: ${out}`);
}
finally {
    await browser?.close();
    if (server && server.exitCode === null && server.signalCode === null) {
        server.kill('SIGTERM');
        if (server.exitCode === null && server.signalCode === null)
            await once(server, 'exit');
    }
    await db?.end();
    await control.query(`DROP DATABASE IF EXISTS ${name}`);
    await control.end();
}
