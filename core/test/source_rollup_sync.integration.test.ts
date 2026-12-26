import {it,expect} from 'vitest';
import {database,page} from './database.ts';
import {run_migrations,revert_migrations} from '../src/migrate.ts';
const {pool}=database();
type P=Awaited<ReturnType<typeof page>>;
const DAY=86_400_000;
const midnight=()=>{const n=new Date();return Date.UTC(n.getUTCFullYear(),n.getUTCMonth(),n.getUTCDate());};
const iso=(ms:number)=>new Date(ms).toISOString();
const observe=(p:P,source:string,at:number)=>pool.query(
 "INSERT INTO component_checks_history (source_id,component_id,page_id,status,observed_at) VALUES ($1,$2,$3,'operational',$4)",
 [source,p.component_id,p.id,iso(at)]);
const row=async(p:P,day:number)=>(await pool.query(
 'SELECT observed_seconds,vouched_until FROM component_observation_days WHERE component_id=$1 AND day=$2::date',[p.component_id,iso(day).slice(0,10)])).rows[0];
it('deleting a long-interval source removes its carried coverage from later days (#41)',async()=>{
 const p=await page(pool),t0=midnight();
 // Source A checks once a day (horizon 3 days) two days ago; B checks today at 00:00:01.
 await pool.query('UPDATE status_sources SET interval_seconds=86400 WHERE id=$1',[p.source_id]);
 const b=(await pool.query("INSERT INTO status_sources (page_id,component_id,kind,interval_seconds) VALUES ($1,$2,'http',60) RETURNING id",[p.id,p.component_id])).rows[0].id;
 await observe(p,p.source_id,t0-2*DAY);
 await observe(p,b,t0+1000);
 expect((await row(p,t0)).observed_seconds).toBe(86400);
 await pool.query('DELETE FROM status_sources WHERE id=$1',[p.source_id]);
 expect(await row(p,t0-2*DAY)).toBeUndefined();
 expect(await row(p,t0)).toMatchObject({observed_seconds:180,vouched_until:new Date(t0+181_000)});
});
it('a cadence edit rebuilds yesterday and today, and leaves older days alone (#41)',async()=>{
 const p=await page(pool),t0=midnight();
 for(const at of [t0-5*DAY+3600_000,t0-DAY+3600_000,t0+1000]) await observe(p,p.source_id,at);
 const old=await row(p,t0-5*DAY);
 expect((await row(p,t0)).observed_seconds).toBe(180);
 await pool.query('UPDATE status_sources SET interval_seconds=300 WHERE id=$1',[p.source_id]);
 expect(await row(p,t0)).toMatchObject({observed_seconds:900,vouched_until:new Date(t0+901_000)});
 expect((await row(p,t0-DAY)).observed_seconds).toBe(900);
 expect(await row(p,t0-5*DAY)).toEqual(old);
 // Other column edits do not rebuild: a marked row stays marked.
 await pool.query('UPDATE component_observation_days SET observed_seconds=1 WHERE component_id=$1 AND day=$2::date',[p.component_id,iso(t0).slice(0,10)]);
 await pool.query("UPDATE status_sources SET enabled=false, timeout_ms=1234 WHERE id=$1",[p.source_id]);
 expect((await row(p,t0)).observed_seconds).toBe(1);
});
it('a cadence edit also rebuilds rows of future days (#41 review)',async()=>{
 const p=await page(pool),t0=midnight();
 await observe(p,p.source_id,t0+DAY);
 expect((await row(p,t0+DAY)).observed_seconds).toBe(180);
 await pool.query('UPDATE status_sources SET interval_seconds=300 WHERE id=$1',[p.source_id]);
 expect((await row(p,t0+DAY)).observed_seconds).toBe(900);
});
it('a delete after a shorter cadence still removes coverage the longer one carried (#41 review)',async()=>{
 const p=await page(pool),t0=midnight();
 await pool.query('UPDATE status_sources SET interval_seconds=86400 WHERE id=$1',[p.source_id]);
 const b=(await pool.query("INSERT INTO status_sources (page_id,component_id,kind,interval_seconds) VALUES ($1,$2,'http',60) RETURNING id",[p.id,p.component_id])).rows[0].id;
 await observe(p,p.source_id,t0-5*DAY);
 await observe(p,b,t0-3*DAY+3600_000);
 expect((await row(p,t0-3*DAY)).observed_seconds).toBe(86400);
 await pool.query('UPDATE status_sources SET interval_seconds=60 WHERE id=$1',[p.source_id]);
 expect((await pool.query('SELECT max_interval_seconds FROM status_sources WHERE id=$1',[p.source_id])).rows[0].max_interval_seconds).toBe(86400);
 // Finished day: the edit leaves it, built under the long cadence.
 expect((await row(p,t0-3*DAY)).observed_seconds).toBe(86400);
 await pool.query('DELETE FROM status_sources WHERE id=$1',[p.source_id]);
 expect((await row(p,t0-3*DAY)).observed_seconds).toBe(180);
});
it('deleting several sources of one component in one statement rebuilds once per row (#41 review)',async()=>{
 const p=await page(pool),t0=midnight();
 const b=(await pool.query("INSERT INTO status_sources (page_id,component_id,kind,interval_seconds) VALUES ($1,$2,'http',60) RETURNING id",[p.id,p.component_id])).rows[0].id;
 await observe(p,p.source_id,t0+1000);await observe(p,b,t0+2000);
 await pool.query('DELETE FROM status_sources WHERE component_id=$1',[p.component_id]);
 expect(await row(p,t0)).toBeUndefined();
 expect((await pool.query('SELECT count(*)::int n FROM component_checks_history WHERE component_id=$1',[p.component_id])).rows[0].n).toBe(0);
});
it('0020 goes down to 0019 and up again',async()=>{
 const n=async()=>(await pool.query("SELECT count(*)::int AS n FROM pg_trigger WHERE tgname IN ('status_sources_delete_history','status_sources_cadence_sync','status_sources_max_interval')")).rows[0].n;
 expect(await n()).toBe(3);
 await revert_migrations(pool,19n);
 expect(await n()).toBe(0);
 await run_migrations(pool);
 expect(await n()).toBe(3);
});
