import {it,expect} from 'vitest';
import {database,page} from './database.ts';
import {page_series} from '../src/daily.ts';
import {UPTIME_DAYS} from '../src/uptime-queries.ts';
import {run_migrations,revert_migrations} from '../src/migrate.ts';
const {pool}=database();
type P=Awaited<ReturnType<typeof page>>;
const observe=(p:P,...at:string[])=>pool.query(
 "INSERT INTO component_checks_history (source_id,component_id,page_id,status,observed_at) SELECT $1,$2,$3,'operational',unnest($4::timestamptz[])",
 [p.source_id,p.component_id,p.id,at]);
const today=async(p:P,now:string)=>(await page_series(pool,p.id,[p.component_id],new Date(now),90)).get(p.component_id)!.at(-1)!;
const lens=async(p:P,now:string)=>(await pool.query(UPTIME_DAYS,[p.id,[p.component_id],'2026-09-01',now.slice(0,10),new Date(now)])).rows.find(r=>r.day===now.slice(0,10));
const minutes=(from:string,n:number)=>Array.from({length:n},(_,i)=>new Date(+new Date(from)+i*60_000).toISOString());
it('a fresh observation after midnight does not cover the minutes before it (#38)',async()=>{
 const p=await page(pool);
 await pool.query('UPDATE status_sources SET interval_seconds=300 WHERE id=$1',[p.source_id]);
 // One check at 00:12 vouches until 00:27; at 00:13 one minute of that has passed.
 await observe(p,'2026-10-01T00:12:00Z');
 const point=await today(p,'2026-10-01T00:13:00Z');
 expect(point).toMatchObject({date:'2026-10-01',status:'unknown',span_seconds:780});
 expect(point.measured?.observed_seconds).toBe(60);
 expect((await lens(p,'2026-10-01T00:13:00Z')).observed_seconds).toBe(60);
 // The stored row still describes the whole day; finished days read it as is.
 expect((await today(p,'2026-10-02T12:00:00Z')).date).toBe('2026-10-02');
});
it('continuous checks from before midnight cover all elapsed time',async()=>{
 const p=await page(pool);
 // 23:59:30 vouches until 00:02:30; today's own checks start at 00:01:30.
 await observe(p,'2026-10-01T23:59:30Z',...minutes('2026-10-02T00:01:30Z',12));
 const point=await today(p,'2026-10-02T00:13:00Z');
 expect(point).toMatchObject({status:'operational',span_seconds:780});
 expect(point.measured?.observed_seconds).toBe(780);
});
it('future rows behind a gap and fractional reads take nothing from elapsed coverage',async()=>{
 const p=await page(pool);
 // 60 s source, 180 s horizon: 00:00-00:03, then 00:05-00:08 (e.g. imported ahead of time).
 await observe(p,'2026-10-03T00:00:00Z','2026-10-03T00:05:00Z');
 expect(await today(p,'2026-10-03T00:02:00Z')).toMatchObject({status:'operational',span_seconds:120,measured:{observed_seconds:120}});
 expect(await today(p,'2026-10-03T00:00:30.100Z')).toMatchObject({status:'operational',span_seconds:30,measured:{observed_seconds:30}});
});
it('the stored row answers today without the recompute when no row is ahead of now (#40)',async()=>{
 const p=await page(pool);
 await pool.query('UPDATE status_sources SET interval_seconds=300 WHERE id=$1',[p.source_id]);
 await observe(p,'2026-10-04T00:12:00Z');
 const row=(await pool.query('SELECT observed_seconds,vouched_until FROM component_observation_days WHERE component_id=$1',[p.component_id])).rows[0];
 expect(row).toMatchObject({observed_seconds:900,vouched_until:new Date('2026-10-04T00:27:00Z')});
 // Prove the stored path: a recompute would now fail the read.
 const c=await pool.connect();
 try {
  await c.query('BEGIN');
  await c.query("CREATE OR REPLACE FUNCTION status_page_day_observed_seconds(p_component uuid,p_day date,p_until timestamptz) RETURNS integer LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'recompute called'; END$$");
  const r=(await c.query(UPTIME_DAYS,[p.id,[p.component_id],'2026-09-01','2026-10-04',new Date('2026-10-04T00:13:00Z')])).rows[0];
  expect(r.observed_seconds).toBe(60);
  // A horizon reaching past midnight is clipped there, so a finished day keeps its total.
  await c.query("INSERT INTO component_checks_history (source_id,component_id,page_id,status,observed_at) VALUES ($1,$2,$3,'operational','2026-10-04T23:55:00Z')",[p.source_id,p.component_id,p.id]);
  const late=(await c.query('SELECT observed_seconds,vouched_until FROM component_observation_days WHERE component_id=$1 AND day=$2',[p.component_id,'2026-10-04'])).rows[0];
  expect(late).toMatchObject({observed_seconds:1200,vouched_until:new Date('2026-10-05T00:00:00Z')});
  const done=(await c.query(UPTIME_DAYS,[p.id,[p.component_id],'2026-09-01','2026-10-05',new Date('2026-10-05T00:00:00Z')])).rows.find((r:{day:string})=>r.day==='2026-10-04');
  expect(done.observed_seconds).toBe(1200);
 } finally { await c.query('ROLLBACK'); c.release(); }
});
it('0019 goes down to 0018 and up again, rebuilding only today\'s rows',async()=>{
 const p=await page(pool);
 // Today's midnight is never after now, so the row is today's on any clock.
 const now=new Date(),todayAt=new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),now.getUTCDate())).toISOString();
 await observe(p,'2026-09-20T10:00:00Z',todayAt);
 const col=async()=>(await pool.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name='component_observation_days' AND column_name='vouched_until'")).rows[0].n;
 expect(await col()).toBe(1);
 await revert_migrations(pool,18n);
 expect(await col()).toBe(0);
 // A cadence edit after the row was written: the backfill must rebuild the total
 // with the same horizon as the tail, not pair the old total with a new tail.
 await pool.query('UPDATE status_sources SET interval_seconds=300 WHERE id=$1',[p.source_id]);
 await run_migrations(pool);
 const t=(await pool.query('SELECT observed_seconds,vouched_until FROM component_observation_days WHERE component_id=$1 AND day=$2::date',[p.component_id,todayAt.slice(0,10)])).rows[0];
 expect(t.observed_seconds).toBe(900);
 expect(+t.vouched_until).toBe(+new Date(todayAt)+900_000);
 const rows=(await pool.query('SELECT day::text,vouched_until FROM component_observation_days WHERE component_id=$1 ORDER BY day',[p.component_id])).rows;
 expect(rows[0]).toMatchObject({day:'2026-09-20',vouched_until:null});
 expect(rows.at(-1).vouched_until).not.toBeNull();
});
it('0018 goes down to 0017 and up again',async()=>{
 const fn=async()=>(await pool.query("SELECT count(*)::int AS n FROM pg_proc WHERE proname='status_page_day_observed_seconds'")).rows[0].n;
 expect(await fn()).toBe(1);
 await revert_migrations(pool,17n);
 expect(await fn()).toBe(0);
 await run_migrations(pool);
 expect(await fn()).toBe(1);
});
