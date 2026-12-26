import {readFileSync} from 'node:fs';
import {it,expect} from 'vitest';
import {database} from './database.ts';
import {apply,dry_run,type Export} from '../src/maintenance_import.ts';
import {page_series} from '../src/daily.ts';
const {pool}=database();
const now=new Date('2026-10-01T12:00:00Z');
const fixture=():Export=>JSON.parse(readFileSync(new URL('./fixtures/kener_maintenance_fixture.json',import.meta.url),'utf8'));
const mapping=()=>new Map([['alpha','Alpha'],['beta','beta']]);
async function setup() {
 const slug=`maintenance-${crypto.randomUUID()}`;
 const id:string=(await pool.query('INSERT INTO pages (slug,name) VALUES ($1,$1) RETURNING id',[slug])).rows[0].id;
 const component=async(name:string)=>(await pool.query('INSERT INTO components (page_id,name) VALUES ($1,$2) RETURNING id',[id,name])).rows[0].id as string;
 const alpha=await component('Alpha'),beta=await component('Beta');
 await pool.query(`INSERT INTO status_sources (component_id,page_id,kind,config,next_due_at)
 VALUES ($1,$2,'http','{"_kener_tag":"beta","url":"https://x.test"}',now()+interval '1 day')`,[beta,id]);
 const subscriber=(await pool.query("INSERT INTO subscribers (page_id,email,state,verified_at) VALUES ($1,'reader@x.test','confirmed',now()) RETURNING id",[id])).rows[0].id;
 await pool.query('INSERT INTO subscriptions (page_id,subscriber_id) VALUES ($1,$2)',[id,subscriber]);
 return {id,slug,alpha,beta};
}
async function counts(id:string) {
 return Object.values((await pool.query(`SELECT
 (SELECT count(*)::int FROM maintenances WHERE page_id=$1) AS m,
 (SELECT count(*)::int FROM maintenance_components WHERE page_id=$1) AS c,
 (SELECT count(*)::int FROM maintenance_occurrences WHERE page_id=$1) AS o,
 (SELECT count(*)::int FROM audit_log WHERE page_id=$1) AS a,
 (SELECT count(*)::int FROM notification_outbox WHERE page_id=$1) AS n`,[id])).rows[0]);
}
it('dry run writes nothing; apply writes exactly plan, links, audit, history, and never sends mail',async()=>{
 const p=await setup(),dry=await dry_run(pool,fixture(),p.slug,mapping(),now);
 expect(dry.totals()).toEqual({series_create:3,series_exist:0,history_record:15,history_exist:0,history_never_closed:1,future:4});
 expect(await counts(p.id)).toEqual([0,0,0,0,0]);const report=dry.render(true);for(const needle of ['DRY RUN','events   19 = 15 + 0 + 4','beta -> Beta','[DEGRADED]'])expect(report).toContain(needle);
 const applied=await apply(pool,fixture(),p.slug,mapping(),now,'test');expect(applied.totals()).toEqual(dry.totals());expect(await counts(p.id)).toEqual([3,4,15,6,0]);
 const stored=(await pool.query(`SELECT import_id,rrule,status,(SELECT array_agg(component_id ORDER BY component_id)
 FROM maintenance_components mc WHERE mc.maintenance_id=m.id) AS components FROM maintenances m WHERE page_id=$1 ORDER BY import_id`,[p.id])).rows;
 expect(stored).toEqual([{import_id:'101',rrule:'FREQ=DAILY',status:'scheduled',components:[p.alpha,p.beta].sort()},{import_id:'102',rrule:'FREQ=DAILY',status:'scheduled',components:[p.alpha]},{import_id:'103',rrule:'FREQ=WEEKLY;BYDAY=SU',status:'scheduled',components:[p.beta]}]);
 expect((await pool.query("SELECT import_id FROM maintenance_occurrences WHERE page_id=$1 AND source_status='SCHEDULED'",[p.id])).rows).toHaveLength(1);
 const audit=(await pool.query("SELECT after FROM audit_log WHERE page_id=$1 AND action='import' AND after->>'import_id'='103'",[p.id])).rows[0].after;
 expect(audit.source.monitors[0].monitor_impact).toBe('DEGRADED');
 const days=await page_series(pool,p.id,[p.alpha,p.beta],now,90),on=(id:string,date:string)=>days.get(id)!.find(p=>p.date===date)!;
 expect(on(p.alpha,'2026-09-28')).toMatchObject({maintenance_seconds:4500,status:'unknown',measured:null});expect(on(p.beta,'2026-09-27').maintenance_seconds).toBe(4500);expect(on(p.alpha,'2026-09-24').maintenance_seconds).toBe(0);
});
it('second import is a complete no-op including audits; later export adds only started events',async()=>{
 const p=await setup();await apply(pool,fixture(),p.slug,mapping(),now,'test');const first=await counts(p.id);
 const ids=async()=>(await pool.query('SELECT id FROM maintenances WHERE page_id=$1 ORDER BY id',[p.id])).rows;
 const original=await ids(),again=await apply(pool,fixture(),p.slug,mapping(),now,'test');expect(again.is_noop()).toBe(true);expect(again.totals()).toMatchObject({series_create:0,series_exist:3,history_record:0,history_exist:15});expect(await counts(p.id)).toEqual(first);expect(await ids()).toEqual(original);
 const later=await apply(pool,fixture(),p.slug,mapping(),new Date('2026-10-03T12:00:00Z'),'test');expect(later.totals()).toMatchObject({series_create:0,history_record:3,history_exist:15,history_never_closed:3,future:1});expect((await counts(p.id))[2]).toBe(18);
});
it('unmapped tags dry-run, refuse atomically, and mapping never crosses page scope',async()=>{
 const p=await setup(),partial=new Map([['alpha','Alpha'],['gamma','Alpha']]),dry=await dry_run(pool,fixture(),p.slug,partial,now);
 expect(dry.unmapped).toEqual(['beta']);expect(dry.unused_mappings).toEqual(['gamma']);expect(dry.render(true)).toContain('APPLY WOULD REFUSE');await expect(apply(pool,fixture(),p.slug,partial,now,'test')).rejects.toMatchObject({code:'Unmapped'});expect(await counts(p.id)).toEqual([0,0,0,0,0]);
 const elsewhere=await setup();await pool.query("INSERT INTO components (page_id,name) VALUES ($1,'Only Elsewhere')",[elsewhere.id]);
 for(const key of ['Only Elsewhere',elsewhere.alpha]){const wrong=mapping();wrong.set('alpha',key);await expect(dry_run(pool,fixture(),p.slug,wrong,now)).rejects.toMatchObject({code:'ComponentKey'});}
 // Matching imported tags wins over a name and ambiguous keys require explicit IDs.
 await pool.query("INSERT INTO components (page_id,name) VALUES ($1,'Alpha')",[p.id]);await expect(dry_run(pool,fixture(),p.slug,mapping(),now)).rejects.toThrow('ambiguous: 2 components match');
 const byId=mapping();byId.set('alpha',p.alpha);expect((await dry_run(pool,fixture(),p.slug,byId,now)).unmapped).toEqual([]);
});
it('refuses exports that would lose data, unknown statuses/schema, duplicate definitions/events',async()=>{
 const p=await setup();
 const cases:Array<[(e:Export)=>void,string]>=[
  [e=>{e.maintenances[0].rrule='FREQ=MONTHLY';},'Rule'],
  [e=>{const last=e.events.find(e=>e.maintenance_id===103&&e.status==='SCHEDULED')!;last.start_date_time+=3600;last.end_date_time+=3600;},'Event'],
  [e=>{e.events.at(-1)!.status='COMPLETED';},'Event'],[e=>{e.events[0].status='ONGOING';},'Event'],[e=>{e.events[0].maintenance_id=999;},'Event'],
  [e=>{e.maintenances[1].status='INACTIVE';},'Definition'],[e=>{e.schema_version=2;},'Schema'],
  [e=>{e.maintenances.push(e.maintenances[0]);},'Definition'],[e=>{e.events.push(e.events[0]);},'Event'],
  [e=>{e.events.push({...e.events[0],id:1000});},'Event'],[e=>{e.events[0].end_date_time=e.events[0].start_date_time;},'Event'],
  [e=>{e.maintenances[0].title=' ';},'Definition'],[e=>{e.maintenances[0].duration_seconds=0;},'Definition'],
 ];
 for(const [mutate,code] of cases){const e=fixture();mutate(e);await expect(dry_run(pool,e,p.slug,mapping(),now)).rejects.toMatchObject({code});}
 await expect(dry_run(pool,fixture(),'no-such-page',mapping(),now)).rejects.toMatchObject({code:'PageNotFound'});expect(await counts(p.id)).toEqual([0,0,0,0,0]);
});
it('a mid-import SQL failure rolls back every preceding series, link, occurrence and audit',async()=>{
 const p=await setup(),weekly=fixture().events.find(e=>e.maintenance_id===103&&e.status==='COMPLETED')!;
 await pool.query(`CREATE FUNCTION fail_import() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.import_id='${weekly.id}' THEN RAISE EXCEPTION 'injected failure'; END IF; RETURN NEW; END $$;
 CREATE TRIGGER fail_import BEFORE INSERT ON maintenance_occurrences FOR EACH ROW EXECUTE FUNCTION fail_import()`);
 try{await expect(apply(pool,fixture(),p.slug,mapping(),now,'test')).rejects.toThrow('injected failure');expect(await counts(p.id)).toEqual([0,0,0,0,0]);}
 finally{await pool.query('DROP TRIGGER fail_import ON maintenance_occurrences; DROP FUNCTION fail_import()');}
 await apply(pool,fixture(),p.slug,mapping(),now,'test');expect(await counts(p.id)).toEqual([3,4,15,6,0]);
});
it('concurrent same-page imports serialize and the second is a no-op',async()=>{
 const p=await setup(),plans=await Promise.all([apply(pool,fixture(),p.slug,mapping(),now,'test'),apply(pool,fixture(),p.slug,mapping(),now,'test')]);
 expect(plans.map(p=>p.is_noop()).sort()).toEqual([false,true]);expect(await counts(p.id)).toEqual([3,4,15,6,0]);
});
it('large signed i64 Kener IDs stay exact in matching, audit and reimport keys',async()=>{
 const {parse_export}=await import('../src/maintenance_import.ts'),{json_encode,serde_datetime}=await import('../src/json.ts');
 const p=await setup(),e=fixture(),id=9007199254740993n;
 e.maintenances[0].id=id;for(const event of e.events)if(event.maintenance_id===101)event.maintenance_id=id;
 const exported=parse_export(json_encode(e));await apply(pool,exported,p.slug,mapping(),now,'test');
 expect((await pool.query("SELECT after->'source'->>'id' AS id,after->'scheduled_start' AS start FROM audit_log WHERE page_id=$1 AND action='import' AND after->>'import_id'=$2",[p.id,String(id)])).rows[0]).toEqual({id:String(id),start:serde_datetime(new Date(e.maintenances[0].start_date_time*1000))});
 expect((await apply(pool,exported,p.slug,mapping(),now,'test')).is_noop()).toBe(true);
});
