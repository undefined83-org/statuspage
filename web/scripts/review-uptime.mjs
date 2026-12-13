/** Synthetic-only Year lens review. Creates/drops its own loopback database.
 * Run after the web build, separately to keep memory use bounded:
 * STATUS_PAGE_TEST_DATABASE_URL=postgres://postgres@127.0.0.1:55487/postgres \
 * REVIEW_UPTIME_OUT=/tmp/status-page-32-uptime node --experimental-strip-types web/scripts/review-uptime.mjs
 * --no-browser runs fixture and EXPLAIN only. --small skips the 2.49M-row archive.
 */
import {randomUUID} from 'node:crypto';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {resolve,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createRequire} from 'node:module';
import {createServer} from 'node:net';
import {createPool} from '../../core/src/db.ts';
import {UPTIME_DAYS} from '../../core/src/uptime-queries.ts';
import {run_migrations} from '../../core/src/migrate.ts';
import {makeData,GROUPS,ONE_GROUPS,INCIDENTS} from './fixtures/uptime.mjs';
import {chromium} from '@playwright/test';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const url=new URL(process.env.STATUS_PAGE_TEST_DATABASE_URL??'');
if(!['127.0.0.1','localhost','[::1]'].includes(url.hostname))throw Error('Disposable loopback PostgreSQL required');
const control=createPool(url.href),name='review_uptime_'+randomUUID().replaceAll('-','');
const out=resolve(process.env.REVIEW_UPTIME_OUT??'/tmp/status-page-32-uptime');
const report={synthetic:true,archiveRows:0,plans:{},states:[],errors:[],comparisons:[]};
let db,server,browser;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
try {
 if(Math.floor(+(await control.query('SHOW server_version_num')).rows[0].server_version_num/10000)!==16)throw Error('PostgreSQL 16 required');
 await control.query(`CREATE DATABASE ${name}`);url.pathname='/'+name;db=createPool(url.href);await run_migrations(db);await mkdir(out,{recursive:true});
 const fixtureIds={};
 for(const [slug,groups] of [['synthetic',GROUPS],['one',ONE_GROUPS]]) {
  const p=(await db.query(`INSERT INTO pages(slug,name,branding) VALUES($1,'undefined83','{"brand":"#2f6fdb","dark":true}') RETURNING id`,[slug])).rows[0].id;
  const D=makeData(groups),ids={};fixtureIds[slug]={page:p,ids};let pos=0;
  for(const g of groups) {
   const gid=(await db.query('INSERT INTO component_groups(page_id,name,position) VALUES($1,$2,$3) RETURNING id',[p,g.name,pos++])).rows[0].id;
   for(const c of g.comps) {
    const id=(await db.query('INSERT INTO components(page_id,group_id,name,position) VALUES($1,$2,$3,$4) RETURNING id',[p,gid,c.name,pos++])).rows[0].id;ids[c.id]=id;
    const source=(await db.query("INSERT INTO status_sources(page_id,component_id,kind) VALUES($1,$2,'http') RETURNING id",[p,id])).rows[0].id;
    const rows=D.months.flatMap(m=>D.month(c.id,m)).filter(d=>d.kind==='day'&&d.checks).map(d=>({day:d.date,checks:d.checks,op:d.op,status:d.status==='unknown'?'operational':d.status,first:new Date(d.date+'T00:00Z').getTime()+d.observed[0][0]*60000,last:new Date(d.date+'T00:00Z').getTime()+d.observed.at(-1)[1]*60000-60000,observed:d.observed.reduce((n,[a,b])=>n+b-a,0)*60,major:d.min.major*60,partial:d.min.partial*60,degraded:d.min.degraded*60}));
    await db.query(`INSERT INTO component_observation_days(component_id,page_id,day,checks,operational_checks,worst_status,first_observed_at,last_observed_at,observed_seconds,major_seconds,partial_seconds,degraded_seconds)
     SELECT $1,$2,x.day::date,x.checks,x.op,x.status,to_timestamp(x.first/1000.0),to_timestamp(x.last/1000.0),x.observed,x.major,x.partial,x.degraded FROM jsonb_to_recordset($3::jsonb) x(day text,checks int,op int,status text,first bigint,last bigint,observed int,major int,partial int,degraded int)`,[id,p,JSON.stringify(rows)]);
    // Today's duration query uses actual samples, as the production reader does.
    const today=D.day(c.id,'2026-10-28');
    await db.query('ALTER TABLE component_checks_history DISABLE TRIGGER USER');
    const samples=Array.from({length:580},(_,i)=>({at:`2026-10-28T${String(Math.floor(i/60)).padStart(2,'0')}:${String(i%60).padStart(2,'0')}:00Z`,status:today.events.find(e=>i>=e.start&&i<e.start+e.dur&&e.status!=='maintenance')?.status??'operational'}));
    await db.query(`INSERT INTO component_checks_history(page_id,component_id,source_id,observed_at,status) SELECT $1,$2,$3,x.at::timestamptz,x.status FROM jsonb_to_recordset($4::jsonb) x(at text,status text)`,[p,id,source,JSON.stringify(samples)]);
    await db.query('ALTER TABLE component_checks_history ENABLE TRIGGER USER');
   }
  }
  for(const inc of INCIDENTS){const id=(await db.query("INSERT INTO incidents(page_id,title,status,started_at,resolved_at) VALUES($1,$2,'resolved',$3::date+interval '12 hours',$3::date+interval '13 hours') RETURNING id",[p,inc.title,inc.date])).rows[0].id;for(const c of D.comps.filter(c=>inc.comps.includes(c.id)||inc.comps.includes('*')))await db.query('INSERT INTO incident_components(page_id,incident_id,component_id) VALUES($1,$2,$3)',[p,id,ids[c.id]]);}
 }
 await db.query('VACUUM ANALYZE component_checks_history,component_observation_days');
 const args=[fixtureIds.synthetic.page,Object.values(fixtureIds.synthetic.ids),'2023-03-01','2026-10-28',new Date('2026-10-28T09:40Z')];
 report.plans.before=(await db.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) '+UPTIME_DAYS,args)).rows[0]['QUERY PLAN'];
 if(!process.argv.includes('--small')) {
  console.log('Seeding synthetic 2.49M-row observation archive');
  const {page:p,ids}=fixtureIds.synthetic,c=ids.gitlab,s=(await db.query('SELECT id FROM status_sources WHERE component_id=$1',[c])).rows[0].id;
  await db.query('ALTER TABLE component_checks_history DISABLE TRIGGER USER');
  await db.query(`INSERT INTO component_checks_history(page_id,component_id,source_id,observed_at,status,detail)
   SELECT $1,$2,$3,'2023-03-14'::timestamptz+g*interval '30 seconds','operational','{"source":"kener-history","interval_seconds":30}' FROM generate_series(0,2489999) g`,[p,c,s]);
  await db.query('ALTER TABLE component_checks_history ENABLE TRIGGER USER');report.archiveRows=2490000;
 }
 await db.query('VACUUM ANALYZE component_checks_history,component_observation_days,components,status_sources');
 // Explain the exact exported route query, without loading the SvelteKit runtime.
 report.plans.days=(await db.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) '+UPTIME_DAYS,args)).rows[0]['QUERY PLAN'];
 const cost=p=>(p.Plan['Shared Hit Blocks']??0)+(p.Plan['Shared Read Blocks']??0);
 report.bufferGrowth={before:cost(report.plans.before[0]),after:cost(report.plans.days[0])};
 if(report.bufferGrowth.after>report.bufferGrowth.before*1.2+100)throw Error('Archive size increased route read buffers');
 await writeFile(join(out,'manifest.json'),JSON.stringify(report,null,2));
 const net=createServer();net.listen(0,'127.0.0.1');await once(net,'listening');const port=net.address().port;await new Promise(r=>net.close(r));const origin='http://127.0.0.1:'+port;
 server=spawn(process.execPath,['--import','./scripts/fixtures/uptime-clock.mjs','build/index-http.js'],{cwd:join(root,'web'),env:{...process.env,DATABASE_URL:url.href,HOST:'127.0.0.1',PORT:String(port),ORIGIN:origin,STATUS_PAGE_PUBLIC_URL:origin,STATUS_PAGE_ROOT_SLUG:'synthetic',STATUS_PAGE_PUBLIC_SUBSCRIBE:'0',PUBLIC_STATIC_DIR:join(root,'public/static')},stdio:['ignore','pipe','pipe']});
 let stderr='';server.stderr.on('data',b=>stderr+=b);
 await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error(stderr||'Server timeout')),15000);server.stdout.on('data',b=>{if(String(b).includes('listening')){clearTimeout(timer);resolve();}});server.once('exit',()=>reject(Error(stderr)));});
 const states={healthy:['2026-09',null],outages:['2026-08','2026-08-12'],gaps:['2025-02','2025-02-08'],earliest:['2023-03','2023-03-14'],current:['2026-10','2026-10-28'],many:['2026-08',null],one:['2026-10',null]};
 for(const [state,[month,day]] of Object.entries(states)) {
  const ids=fixtureIds[state==='one'?'one':'synthetic'].ids;
  const q=new URLSearchParams({year:month.slice(0,4),month,selected:ids.gitlab,target:'99.9',service:'all'});if(day)q.set('day',day);
  const path=(state==='one'?'/one':'')+'/uptime?'+q,response=await fetch(origin+path),html=await response.text();
  if(response.status!==200||!html.includes('c2-burn')||html.includes('import('))throw Error(`${state}: SSR failed, HTTP ${response.status}`);
  await writeFile(join(out,state+'.html'),html);report.states.push({state,path,status:response.status,ssr:true,cacheControl:response.headers.get('cache-control'),hydrated:html.includes('import(')});await sleep(550);
 }
 await writeFile(join(out,'manifest.json'),JSON.stringify(report,null,2));
 if(!process.argv.includes('--no-browser')) {
  browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?{executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH}:{})});
  const context=await browser.newContext({deviceScaleFactor:1,javaScriptEnabled:true}),assets=new Map();let next=0;
  await context.route('**/*',async route=>{const req=route.request();if(!req.url().startsWith(origin))throw Error('External browser request');const asset=/\/(static|_pub)\//.test(new URL(req.url()).pathname);if(asset&&assets.has(req.url()))return route.fulfill(assets.get(req.url()));const at=Math.max(Date.now(),next);next=at+550;await sleep(Math.max(0,at-Date.now()));const r=await route.fetch();if(r.status()>=400)report.errors.push(`${r.status()} ${req.url()}`);const value={status:r.status(),headers:r.headers(),body:await r.body()};if(asset)assets.set(req.url(),value);return route.fulfill(value);});
  const page=await context.newPage();page.on('pageerror',e=>report.errors.push(String(e)));
  // Use the image comparator shipped with our pinned Playwright version.
  const require=createRequire(import.meta.url);
  const bundle=require(join(dirname(require.resolve('playwright-core/package.json')),'lib/coreBundle.js'));
  const compare=bundle.utils.getComparator('image/png');
  for(const width of [390,1440])for(const [state,[month,day]] of Object.entries(states)) {
   const ids=fixtureIds[state==='one'?'one':'synthetic'].ids,q=new URLSearchParams({year:month.slice(0,4),month,selected:ids.gitlab,target:'99.9',service:'all'});if(day)q.set('day',day);
   const path=(state==='one'?'/one':'')+'/uptime?'+q;await page.setViewportSize({width,height:900});await page.goto(origin+path);await page.locator('.c2-burn').waitFor();await page.evaluate(()=>document.fonts.ready);
   const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth);if(overflow)report.errors.push(`${state}-${width}: horizontal overflow`);
   const file=`combo-2-${state}-${width}.png`;const actual=await page.screenshot({path:join(out,file),fullPage:true});report.states.push({state,width,path,file,javaScript:true});
   try {
    const reference=await readFile(join(root,'.design-ref',file)),comparison=compare(actual,reference,{threshold:.2});
    report.comparisons.push({state,width,match:!comparison,detail:comparison?.errorMessage??'Match'});
    if(comparison?.diff)await writeFile(join(out,`diff-${state}-${width}.png`),comparison.diff);
   } catch(error) {report.comparisons.push({state,width,match:false,detail:String(error)});}
  }
  await context.close();
 }
 await writeFile(join(out,'manifest.json'),JSON.stringify(report,null,2));
 console.log(JSON.stringify({out,archiveRows:report.archiveRows,plan:report.plans.days[0],states:report.states.length,errors:report.errors},null,2));
 if(report.errors.length)throw Error(report.errors.join('\n'));
} catch(error) {
 report.errors.push(String(error));await writeFile(join(out,'manifest.json'),JSON.stringify(report,null,2));throw error;
} finally {
 await browser?.close();if(server&&server.exitCode===null&&server.signalCode===null){server.kill('SIGTERM');await once(server,'exit');}
 await db?.end();await control.query(`DROP DATABASE IF EXISTS ${name}`);await control.end();
}
