import {describe,it,expect} from 'vitest';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {resolve} from 'node:path';
import {enabled,harness} from '../integration/support';
describe.skipIf(!enabled||process.env.STATUS_PAGE_TEST_HTTP!=='1')('uptime SSR over the built HTTP listener',()=>{
 const h=harness();
 it('serves root/named pages without hydration, with real URL links, forms, cache and CSP',async()=>{
  const p=await h.page('year-review'),c=await h.component(p.id,'Public API');
  await h.component(p.id,'Second API');
  await h.db().query(`INSERT INTO component_observation_days(component_id,page_id,day,checks,operational_checks,worst_status,first_observed_at,last_observed_at,observed_seconds)
    SELECT $1,$2,d::date,1440,1440,'operational',d,d+interval '23 hours',86400 FROM generate_series('2023-03-14'::timestamp,'2023-03-31',interval '1 day') d`,[c,p.id]);
  const database=(await h.db().query('SELECT current_database() AS name')).rows[0].name;
  const url=new URL(process.env.STATUS_PAGE_TEST_DATABASE_URL!);url.pathname='/'+database;
  const server=spawn(process.execPath,['build/index-http.js'],{cwd:resolve('.'),env:{...process.env,DATABASE_URL:url.href,HOST:'127.0.0.1',PORT:'0',STATUS_PAGE_ROOT_SLUG:p.slug,STATUS_PAGE_PUBLIC_SUBSCRIBE:'0',PUBLIC_STATIC_DIR:resolve('../public/static')},stdio:['ignore','pipe','pipe']});
  try {
   const origin=await new Promise<string>((res,rej)=>{const timer=setTimeout(()=>rej(Error('Startup timeout')),10000);server.stdout.on('data',b=>{const m=/listening on 127\.0\.0\.1:(\d+)/.exec(String(b));if(m){clearTimeout(timer);res('http://127.0.0.1:'+m[1]);}});server.once('exit',()=>rej(Error('Server exited')));});
   const response=await fetch(origin+`/uptime?year=2023&month=2023-03&target=99.95&selected=${c}`),html=await response.text();
   expect(response.status).toBe(200);expect(response.headers.get('cache-control')).toBe('public, max-age=15');expect(response.headers.get('content-security-policy')).not.toContain("script-src 'unsafe-inline'");
   expect(html).toContain('Uptime history');expect(html).toContain('name="service"');expect(html).toContain('action="/uptime"');expect(html).toContain('target=99.95');expect(html).toContain('aria-current="page">Uptime');expect(html).not.toContain('import(');expect(html).not.toContain('/_pub/immutable/entry');
   const yearLink=html.match(/<a[^>]+data-act="year"[^>]+href="([^"]+)"/)![1].replaceAll('&amp;','&');
   expect((await fetch(origin+yearLink)).status).toBe(200);
   const missing=await fetch(origin+'/uptime?selected=00000000-0000-4000-8000-000000000000');expect(missing.status).toBe(404);
   const named=await h.page('named');await h.component(named.id,'Named service');
   const namedHtml=await (await fetch(origin+'/named/uptime')).text();expect(namedHtml).toContain('href="/named/uptime?');
   const redirect=await fetch(origin+'/year-review/uptime?year=2023',{redirect:'manual'});expect(redirect.status).toBe(301);expect(redirect.headers.get('location')).toBe('/uptime?year=2023');
  } finally {server.kill('SIGTERM');await once(server,'exit');}
 },20000);
});
