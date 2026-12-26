import {mkdtemp,readdir,copyFile,rm} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe,it,expect} from 'vitest';
import {database} from './database.ts';
import {run_migrations,revert_migrations,MIGRATIONS_DIR,type Queryable} from '../src/index.ts';
import {apply,type Export} from '../src/maintenance_import.ts';
async function subset(to:number) {
 const dir=await mkdtemp(path.join(os.tmpdir(),'core-recovery-'));
 for(const name of await readdir(MIGRATIONS_DIR))if(Number(name.slice(0,4))<=to)await copyFile(path.join(MIGRATIONS_DIR,name),path.join(dir,name));
 return dir;
}
async function snapshot(pool:Queryable) {
 return (await pool.query(`SELECT string_agg(x,E'\n' ORDER BY x) AS schema FROM (
 SELECT format('col %s.%s %s null=%s default=%s',table_name,column_name,data_type,is_nullable,coalesce(column_default,'')) AS x
 FROM information_schema.columns WHERE table_schema='public' AND table_name<>'_sqlx_migrations'
 UNION ALL SELECT format('con %s %s %s',conrelid::regclass,conname,pg_get_constraintdef(oid)) FROM pg_constraint WHERE connamespace='public'::regnamespace
 UNION ALL SELECT format('idx %s',indexdef) FROM pg_indexes WHERE schemaname='public' AND tablename<>'_sqlx_migrations'
 UNION ALL SELECT format('fn %s',p.oid::regprocedure) FROM pg_proc p WHERE pronamespace='public'::regnamespace
 UNION ALL SELECT format('trg %s %s',tgrelid::regclass,tgname) FROM pg_trigger WHERE NOT tgisinternal) s`)).rows[0].schema;
}
const page=async(db:Queryable,slug:string)=>(await db.query('INSERT INTO pages (slug,name) VALUES ($1,$1) RETURNING id',[slug])).rows[0].id as string;
const component=async(db:Queryable,p:string,name:string,pos=0)=>(await db.query('INSERT INTO components (page_id,name,position) VALUES ($1,$2,$3) RETURNING id',[p,name,pos])).rows[0].id as string;
const audit_ids=async(db:Queryable)=>(await db.query('SELECT id FROM audit_log ORDER BY id')).rows.map(r=>r.id);
describe('populated 0005 → 0009 → 0005 → 0009',()=>{
 const {pool}=database(false);
 it('restores schema names, original incident links, maintenance states, history and audit narrowing',async()=>{
  const old=await subset(5);
  try {
   await run_migrations(pool,old);const schema=await snapshot(pool);
   const a=await page(pool,'a'),b=await page(pool,'b'),api=await component(pool,a,'API'),db=await component(pool,a,'DB',1),web=await component(pool,a,'Web',2),other=await component(pool,b,'Other');
   const source=(await pool.query("INSERT INTO status_sources (component_id,page_id,kind,interval_seconds) VALUES ($1,$2,'http',60) RETURNING id",[api,a])).rows[0].id;
   await pool.query(`INSERT INTO component_checks_history (source_id,component_id,page_id,status,observed_at)
    SELECT $1,$2,$3,'operational',g FROM generate_series('2026-09-20T00:00:00Z'::timestamptz,'2026-09-20T23:59:00Z'::timestamptz,interval '60 seconds') g`,[source,api,a]);
   const incident=async(p:string,c:string|null,title:string)=>(await pool.query("INSERT INTO incidents (page_id,component_id,title,created_at) VALUES ($1,$2,$3,now()-interval '1 hour') RETURNING id",[p,c,title])).rows[0].id as string;
   const inc=await incident(a,api,'api down'),wide=await incident(a,null,'everything slow'),incB=await incident(b,other,'other down');
   await pool.query("INSERT INTO incident_updates (page_id,incident_id,status,body) VALUES ($1,$2,'investigating','looking')",[a,inc]);
   const maintenance=async(status:string)=>(await pool.query("INSERT INTO maintenances (page_id,title,status,scheduled_start,scheduled_end) VALUES ($1,$2,$2,now(),now()+interval '1 hour') RETURNING id",[a,status])).rows[0].id as string;
   const scheduled=await maintenance('scheduled'),progress=await maintenance('in_progress'),completed=await maintenance('completed');
   for(const [p,action] of [[a,'create'],[a,'update'],[b,'create']])await pool.query("INSERT INTO audit_log (page_id,actor,action,entity_type) VALUES ($1,'seed',$2,'incident')",[p,action]);
   const before=await audit_ids(pool);await run_migrations(pool);
   expect((await pool.query('SELECT incident_id,component_id,page_id FROM incident_components ORDER BY page_id=$1 DESC',[a])).rows).toEqual([{incident_id:inc,component_id:api,page_id:a},{incident_id:incB,component_id:other,page_id:b}]);
   expect((await pool.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name='incidents' AND column_name='component_id'")).rows[0].n).toBe(0);
   expect((await pool.query("SELECT checks,observed_seconds FROM component_observation_days WHERE component_id=$1 AND day='2026-09-20'",[api])).rows[0]).toEqual({checks:1440,observed_seconds:86400});
   await pool.query('INSERT INTO incident_components (incident_id,component_id,page_id) VALUES ($1,$2,$3)',[inc,db,a]);
   await pool.query('INSERT INTO maintenance_components (maintenance_id,component_id,page_id) VALUES ($1,$2,$3)',[progress,web,a]);
   await pool.query("UPDATE maintenances SET status='verifying' WHERE id=$1",[progress]);
   for(const claimed of [a,b])await expect(pool.query('INSERT INTO incident_components (incident_id,component_id,page_id) VALUES ($1,$2,$3)',[inc,other,claimed])).rejects.toMatchObject({code:'23503'});
   await revert_migrations(pool,5);expect(await snapshot(pool)).toBe(schema);
   expect((await pool.query('SELECT id,component_id FROM incidents ORDER BY title')).rows).toEqual([{id:inc,component_id:api},{id:wide,component_id:null},{id:incB,component_id:other}]);
   expect((await pool.query('SELECT id,status FROM maintenances ORDER BY title')).rows).toEqual([{id:completed,status:'completed'},{id:progress,status:'in_progress'},{id:scheduled,status:'scheduled'}]);
   expect((await pool.query('SELECT count(*)::int AS n FROM component_checks_history')).rows[0].n).toBe(1440);expect((await pool.query('SELECT count(*)::int AS n FROM incident_updates')).rows[0].n).toBe(1);
   expect(await audit_ids(pool)).toEqual(expect.arrayContaining(before));
   const narrowed=(await pool.query("SELECT page_id,action,entity_type,entity_id,before,after FROM audit_log WHERE actor='migration:0006-down' ORDER BY entity_type,action")).rows;
   expect(narrowed).toHaveLength(3);expect(narrowed[0]).toMatchObject({page_id:a,action:'narrow_components',entity_type:'incident',entity_id:inc,after:{component_id:api}});expect(narrowed[0].before.component_ids.sort()).toEqual([api,db].sort());
   expect(narrowed[1]).toMatchObject({action:'narrow_components',entity_type:'maintenance',entity_id:progress,before:{component_ids:[web]}});expect(narrowed[2]).toMatchObject({action:'narrow_status',entity_id:progress,before:{status:'verifying'}});
   await run_migrations(pool,old);await run_migrations(pool);
   expect((await pool.query('SELECT count(*)::int AS n FROM incident_components')).rows[0].n).toBe(2);
   expect((await pool.query("SELECT checks,observed_seconds FROM component_observation_days WHERE component_id=$1 AND day='2026-09-20'",[api])).rows[0]).toEqual({checks:1440,observed_seconds:86400});
  }finally{await rm(old,{recursive:true});}
 },30000);
});
describe('populated 0007 → 0009 → 0007 → 0009',()=>{
 const {pool}=database(false);
 it('preserves pending/confirmed subscriptions, audits cross-page cleanup, outbox loss and opt-outs without addresses',async()=>{
  const old=await subset(7);
  try {
   await run_migrations(pool,old);const schema=await snapshot(pool),a=await page(pool,'a'),b=await page(pool,'b'),api=await component(pool,a,'API'),other=await component(pool,b,'Other');
   const sub=async(p:string,email:string,state:string)=>(await pool.query("INSERT INTO subscribers (page_id,email,state,confirm_token_hash) VALUES ($1,$2,$3,CASE WHEN $3='pending' THEN md5($2) END) RETURNING id",[p,email,state])).rows[0].id as string;
   const pending=await sub(a,'pending@x.test','pending'),confirmed=await sub(a,'confirmed@x.test','confirmed'),leaver=await sub(a,'leaver@x.test','confirmed'),onB=await sub(b,'b@x.test','confirmed');
   const pref=async(p:string,s:string,c:string|null)=>(await pool.query('INSERT INTO subscriptions (page_id,subscriber_id,component_id) VALUES ($1,$2,$3) RETURNING id',[p,s,c])).rows[0].id as string;
   await pref(a,pending,null);await pref(a,confirmed,api);await pref(a,leaver,null);await pref(b,onB,other);const cross=await pref(a,confirmed,other),duplicate=await pref(a,confirmed,api);
   await pool.query("INSERT INTO audit_log (page_id,actor,action,entity_type) VALUES ($1,'seed','create','page')",[a]);const before=await audit_ids(pool);await run_migrations(pool);
   expect((await pool.query("SELECT page_id,action,entity_id FROM audit_log WHERE actor='migration:0008-up'")).rows).toEqual([{page_id:a,action:'drop_cross_page',entity_id:cross}]);
   expect((await pool.query('SELECT component_id FROM subscriptions WHERE subscriber_id=$1',[confirmed])).rows).toEqual([{component_id:api}]);expect((await pool.query('SELECT id FROM subscriptions WHERE id=$1',[duplicate])).rows).toEqual([]);
   expect((await pool.query("SELECT verified_at=created_at AS dated FROM subscribers WHERE state='confirmed'")).rows.every(r=>r.dated)).toBe(true);
   const subscribers=async()=>(await pool.query('SELECT id,page_id,email,state,confirm_token_hash,unsubscribe_token_hash,created_at::text FROM subscribers WHERE id<>$1 ORDER BY id',[leaver])).rows;
   const prefs=async()=>(await pool.query('SELECT id,page_id,subscriber_id,component_id FROM subscriptions WHERE subscriber_id<>$1 ORDER BY id',[leaver])).rows;
   const keepSubscribers=await subscribers(),keepPrefs=await prefs();
   // notify.rs belongs to service. Seed its native rows to exercise the same migration assertions.
   for(const [s,p,state] of [[confirmed,a,'sent'],[leaver,a,'failed']])await pool.query("INSERT INTO notification_outbox (page_id,subscriber_id,kind,event_key,payload,state) VALUES ($1,$2,'incident_created',$3,'{}',$4)",[p,s,String(s),state]);
   await pool.query("UPDATE subscribers SET state='unsubscribed',unsubscribed_at=now() WHERE id=$1",[leaver]);
   const newSubscriber=(await pool.query("INSERT INTO subscribers (page_id,email,state,confirm_token_hash,confirm_issued_at) VALUES ($1,'new@x.test','pending','new-hash',now()) RETURNING id",[b])).rows[0].id;
   await pref(b,newSubscriber,null);
   await pool.query("INSERT INTO notification_outbox (page_id,subscriber_id,kind,event_key,payload) VALUES ($1,$2,'verify','new','{}')",[b,newSubscriber]);
   await expect(pref(a,pending,other)).rejects.toMatchObject({code:'23503'});
   await revert_migrations(pool,7);expect(await snapshot(pool)).toBe(schema);expect((await subscribers()).filter(r=>r.id!==newSubscriber)).toEqual(keepSubscribers);expect((await prefs()).filter(r=>r.subscriber_id!==newSubscriber)).toEqual(keepPrefs);expect((await pool.query('SELECT state FROM subscribers WHERE id=$1',[newSubscriber])).rows[0].state).toBe('pending');expect((await pool.query('SELECT id FROM subscribers WHERE id=$1',[leaver])).rows).toEqual([]);
   const audit=(await pool.query("SELECT page_id,action,entity_id,before FROM audit_log WHERE actor='migration:0008-down'")).rows;
   expect(audit).toEqual(expect.arrayContaining([{page_id:a,action:'drop_outbox',entity_id:null,before:{sent:1,failed:1}},{page_id:b,action:'drop_outbox',entity_id:null,before:{pending:1}},expect.objectContaining({page_id:a,action:'drop_unsubscribed',entity_id:leaver})]));
   expect((await pool.query("SELECT string_agg(coalesce(before::text,'')||coalesce(after::text,''),' ') AS text FROM audit_log")).rows[0].text).not.toContain('@');expect(await audit_ids(pool)).toEqual(expect.arrayContaining(before));
   await run_migrations(pool,old);await run_migrations(pool);expect((await pool.query("SELECT to_regclass('notification_outbox')::text AS name")).rows[0].name).toBe('notification_outbox');expect((await pool.query('SELECT count(*)::int AS n FROM subscribers')).rows[0].n).toBe(4);
  }finally{await rm(old,{recursive:true});}
 },30000);
});
describe('populated 0008 → 0009 → 0008 → 0009',()=>{
 const {pool}=database(false);
 it('one-offs survive exactly; recurring definitions and occurrences are audited on downgrade and reimport restores history',async()=>{
  const old=await subset(8);
  try {
   await run_migrations(pool,old);const schema=await snapshot(pool),a=await page(pool,'a'),b=await page(pool,'b'),alpha=await component(pool,a,'Alpha'),beta=await component(pool,a,'Beta'),other=await component(pool,b,'Other');
   for(const [p,status,c] of [[a,'scheduled',alpha],[a,'in_progress',beta],[a,'verifying',null],[a,'completed',alpha],[b,'scheduled',other]]) {
    const id=(await pool.query("INSERT INTO maintenances (page_id,title,status,scheduled_start,scheduled_end) VALUES ($1,$2,$2,now(),now()+interval '1 hour') RETURNING id",[p,status])).rows[0].id;
    if(c)await pool.query('INSERT INTO maintenance_components (maintenance_id,component_id,page_id) VALUES ($1,$2,$3)',[id,c,p]);
   }
   const oneOffSQL=`SELECT m.id,m.page_id,m.title,m.status,m.scheduled_start::text,m.scheduled_end::text,
    coalesce((SELECT array_agg(mc.component_id ORDER BY mc.component_id) FROM maintenance_components mc WHERE mc.maintenance_id=m.id),'{}') AS components
    FROM maintenances m ORDER BY m.id`;
   const oneOffs=(await pool.query(oneOffSQL)).rows;await pool.query("INSERT INTO audit_log (page_id,actor,action,entity_type) VALUES ($1,'seed','create','page')",[a]);const before=await audit_ids(pool);await run_migrations(pool);
   expect((await pool.query('SELECT count(*)::int AS n FROM maintenances WHERE rrule IS NOT NULL')).rows[0].n).toBe(0);expect((await pool.query(oneOffSQL)).rows).toEqual(oneOffs);
   const series=(await pool.query("INSERT INTO maintenances (page_id,title,status,scheduled_start,scheduled_end,rrule) VALUES ($1,'nightly','scheduled','2026-09-01T02:00Z','2026-09-01T02:45Z','FREQ=DAILY') RETURNING id",[b])).rows[0].id;
   await pool.query('INSERT INTO maintenance_components (maintenance_id,component_id,page_id) VALUES ($1,$2,$3)',[series,other,b]);
   await pool.query("INSERT INTO maintenance_occurrences (maintenance_id,page_id,starts_at,ends_at) VALUES ($1,$2,'2026-09-02T02:00Z','2026-09-02T02:45Z')",[series,b]);
   for(const sql of ["UPDATE maintenances SET status='in_progress' WHERE rrule IS NOT NULL","UPDATE maintenances SET rrule='FREQ=MONTHLY' WHERE rrule IS NOT NULL"])await expect(pool.query(sql)).rejects.toMatchObject({code:'23514'});
   await expect(pool.query("INSERT INTO maintenance_occurrences (maintenance_id,page_id,starts_at,ends_at) VALUES ($1,$2,'2026-09-03T02:00Z','2026-09-03T02:45Z')",[series,a])).rejects.toMatchObject({code:'23503'});
   const exported:Export=JSON.parse(readFileSync(new URL('./fixtures/kener_maintenance_fixture.json',import.meta.url),'utf8')),mapping=new Map([['alpha','Alpha'],['beta','Beta']]),now=new Date('2026-10-01T12:00Z');
   expect((await apply(pool,exported,'a',mapping,now,'test')).totals()).toMatchObject({series_create:3,history_record:15});
   await revert_migrations(pool,8);expect(await snapshot(pool)).toBe(schema);expect((await pool.query(oneOffSQL)).rows).toEqual(oneOffs);
   const audit=(await pool.query("SELECT page_id,action,entity_id,before FROM audit_log WHERE actor='migration:0009-down'")).rows;
   const recurring=audit.filter(r=>r.action==='drop_recurring');expect(recurring).toHaveLength(4);expect(recurring.find(r=>r.entity_id===series)).toMatchObject({page_id:b,before:{rrule:'FREQ=DAILY',component_ids:[other]}});expect(recurring.filter(r=>r.page_id===a).every(r=>r.before.import_source==='kener')).toBe(true);
   const dropped=audit.filter(r=>r.action==='drop_occurrences');expect(dropped.reduce((n,r)=>n+r.before.count,0)).toBe(16);expect(dropped.some(r=>r.page_id===b&&r.before.count===1)).toBe(true);expect(await audit_ids(pool)).toEqual(expect.arrayContaining(before));
   await run_migrations(pool,old);await run_migrations(pool);expect((await apply(pool,exported,'a',mapping,now,'test')).totals()).toMatchObject({series_create:3,history_record:15});
   expect((await pool.query('SELECT count(*)::int AS n FROM maintenance_occurrences')).rows[0].n).toBe(15);expect((await pool.query(oneOffSQL.replace('ORDER BY m.id','WHERE m.rrule IS NULL ORDER BY m.id'))).rows).toEqual(oneOffs);
  }finally{await rm(old,{recursive:true});}
 },30000);
});
