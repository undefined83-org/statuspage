import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {it,expect} from 'vitest';
import {database,page} from './database.ts';
import {import_history} from '../src/history_import.ts';
import {classify,type DayRollup} from '../src/daily.ts';
import {run_migrations,revert_migrations,MIGRATIONS_DIR} from '../src/migrate.ts';
const {pool}=database();
const start=1785196800;
async function setup() {
  const p=await page(pool);
  await pool.query(`UPDATE status_sources SET config='{"_import_tag":"kener-import","_kener_tag":"alpha"}' WHERE id=$1`,[p.source_id]);
  return p;
}
async function imported(p:Awaited<ReturnType<typeof setup>>,seconds:number[],dry_run=false) {
  const dir=await mkdtemp(path.join(os.tmpdir(),'history-cadence-'));
  try {
    const file=path.join(dir,'export.ndjson');
    await writeFile(file,seconds.map(s=>JSON.stringify({tag:'alpha',timestamp:start+s,status:'UP'})).reverse().join('\n'));
    return await import_history(pool,{file,page:p.slug,dry_run});
  } finally {await rm(dir,{recursive:true,force:true});}
}
const times=(cadence:number)=>Array.from({length:86400/cadence},(_,i)=>i*cadence);
async function rollup(component:string,day='2026-07-28'):Promise<DayRollup> {
  return (await pool.query('SELECT *,day::text FROM component_observation_days WHERE component_id=$1 AND day=$2',[component,day])).rows[0];
}
it.each([300,3600])('imports a complete %is cadence day with full operational coverage',async cadence=>{
  const p=await setup();
  const preview=await imported(p,times(cadence),true);
  expect(preview.cadence_seconds).toEqual({alpha:cadence});
  const result=await imported(p,times(cadence));
  expect(result).toMatchObject({imported:86400/cadence,cadence_seconds:{alpha:cadence}});
  const r=await rollup(p.component_id);
  expect(r.observed_seconds).toBe(86400);expect(classify(r,86400)[0]).toBe('operational');
  expect((await pool.query("SELECT DISTINCT detail->'interval_seconds' AS cadence FROM component_checks_history WHERE component_id=$1",[p.component_id])).rows).toEqual([{cadence}]);
});
it('leaves a six-hour hole uncovered in a five-minute series',async()=>{
  const p=await setup();
  const result=await imported(p,times(300).filter(s=>s<6*3600||s>=12*3600));
  expect(result.cadence_seconds).toEqual({alpha:300});
  const r=await rollup(p.component_id);
  expect(r.checks).toBe(216);expect(r.observed_seconds).toBe(65400);
  expect(classify(r,86400)[0]).toBe('unknown');
});
it('uses the source interval when a tag has only one distinct timestamp',async()=>{
  const p=await setup();await pool.query('UPDATE status_sources SET interval_seconds=120 WHERE id=$1',[p.source_id]);
  expect(await imported(p,[0,0])).toMatchObject({imported:1,duplicates_skipped:1,cadence_seconds:{alpha:120}});
  expect((await rollup(p.component_id)).observed_seconds).toBe(360);
});
it('preserves the old horizon for live observations without interval_seconds',async()=>{
  const p=await setup();
  await pool.query(`INSERT INTO component_checks_history (source_id,component_id,page_id,status,observed_at,detail)
    SELECT $1,$2,$3,'operational',to_timestamp($4::int+s),CASE WHEN s%600=0 THEN NULL ELSE '{"source":"prober"}'::jsonb END
    FROM generate_series(0,86100,300) s`,[p.source_id,p.component_id,p.id,start]);
  const r=await rollup(p.component_id);
  expect(r.checks).toBe(288);expect(r.observed_seconds).toBe(51840);expect(classify(r,86400)[0]).toBe('unknown');
});
it('uses the last pre-midnight row detail for carry and rebuilds days reached by inserts, updates and deletes',async()=>{
  const p=await setup();
  await imported(p,times(300).filter(s=>s>=600));
  expect((await rollup(p.component_id)).observed_seconds).toBe(85800);
  const args=[p.source_id,p.component_id,p.id];
  const prev=(await pool.query(`INSERT INTO component_checks_history (source_id,component_id,page_id,status,observed_at,detail)
    VALUES ($1,$2,$3,'operational','2026-07-27T23:55:00Z','{"interval_seconds":300}') RETURNING id`,args)).rows[0].id;
  expect((await rollup(p.component_id)).observed_seconds).toBe(86400);
  await pool.query(`UPDATE component_checks_history SET detail='{"interval_seconds":60}' WHERE id=$1`,[prev]);
  expect((await rollup(p.component_id)).observed_seconds).toBe(85800);
  await pool.query(`UPDATE component_checks_history SET detail='{"interval_seconds":300}' WHERE id=$1`,[prev]);
  expect((await rollup(p.component_id)).observed_seconds).toBe(86400);
  await pool.query('DELETE FROM component_checks_history WHERE id=$1',[prev]);
  expect((await rollup(p.component_id)).observed_seconds).toBe(85800);
});
it.each([0,-1,86401,2147483648,'999999999999999999999999999999','300x','',null,1.5,{},true])('safely falls back for invalid detail cadence %j',async value=>{
  const p=await setup();
  await pool.query(`INSERT INTO component_checks_history (source_id,component_id,page_id,status,observed_at,detail)
    VALUES ($1,$2,$3,'operational','2026-07-28T12:00:00Z',$4)`,[p.source_id,p.component_id,p.id,JSON.stringify({interval_seconds:value})]);
  expect((await rollup(p.component_id)).observed_seconds).toBe(180);
});
it.each([[1,60],[86400,86400]])('accepts the cadence boundary %is',async(cadence,observed)=>{
  const p=await setup();
  await pool.query(`INSERT INTO component_checks_history (source_id,component_id,page_id,status,observed_at,detail)
    VALUES ($1,$2,$3,'operational','2026-07-28T00:00:00Z',$4)`,[p.source_id,p.component_id,p.id,JSON.stringify({interval_seconds:cadence})]);
  expect((await rollup(p.component_id)).observed_seconds).toBe(observed);
});
it('0012 down restores exact 0007 function bodies and coverage; up rebuilds without changing history',async()=>{
  const p=await setup();await imported(p,times(300));
  const history=(await pool.query('SELECT * FROM component_checks_history WHERE component_id=$1 ORDER BY observed_at',[p.component_id])).rows;
  await revert_migrations(pool,11);
  try {
    const original=await readFile(path.join(MIGRATIONS_DIR,'0007_observation_days.up.sql'),'utf8');
    for(const name of ['status_page_rebuild_observation_day','status_page_observation_days_sync']) {
      const body=original.slice(original.indexOf('CREATE FUNCTION '+name)).split('AS $$')[1].split('$$;')[0];
      expect((await pool.query('SELECT prosrc FROM pg_proc WHERE proname=$1',[name])).rows[0].prosrc).toBe(body);
    }
    expect((await rollup(p.component_id)).observed_seconds).toBe(51840);
    expect((await pool.query("SELECT to_regprocedure('status_page_observation_interval(jsonb,integer)') AS f")).rows[0].f).toBeNull();
  } finally {await run_migrations(pool);}
  expect((await rollup(p.component_id)).observed_seconds).toBe(86400);
  expect((await pool.query('SELECT * FROM component_checks_history WHERE component_id=$1 ORDER BY observed_at',[p.component_id])).rows).toEqual(history);
});
it('detects cadence per tag across the file, counts NO_DATA timestamps, and never inserts them',async()=>{
  const p=await setup(),dir=await mkdtemp(path.join(os.tmpdir(),'history-cadence-'));
  try {
    const file=path.join(dir,'export.ndjson');
    await writeFile(file,[
      {tag:'alpha',timestamp:start+600,status:'UP'},
      {tag:'beta',timestamp:start,status:'UP'},
      {tag:'alpha',timestamp:start+300,status:'NO_DATA'},
      {tag:'alpha',timestamp:start,status:'UP'},
    ].map(r=>JSON.stringify(r)).join('\n'));
    expect(await import_history(pool,{file,page:p.slug})).toMatchObject({
      imported:2,no_data_skipped:1,unmapped:{beta:1},cadence_seconds:{alpha:300,beta:null}
    });
    const r=await rollup(p.component_id);
    expect(r.checks).toBe(2);expect(r.observed_seconds).toBe(1500);
  } finally {await rm(dir,{recursive:true,force:true});}
});
it('retains per-tag cadence when two tags map to the same source in one batch',async()=>{
  const p=await setup(),dir=await mkdtemp(path.join(os.tmpdir(),'history-cadence-'));
  try {
    const file=path.join(dir,'export.ndjson');
    await writeFile(file,[
      {tag:'alpha',timestamp:start,status:'UP'},
      {tag:'beta',timestamp:start+3600,status:'UP'},
      {tag:'alpha',timestamp:start+300,status:'UP'},
      {tag:'beta',timestamp:start+7200,status:'UP'},
    ].map(r=>JSON.stringify(r)).join('\n'));
    expect(await import_history(pool,{file,page:p.slug,mapping:new Map([['beta',p.component_id]])})).toMatchObject({
      imported:4,cadence_seconds:{alpha:300,beta:3600}
    });
    const rows=(await pool.query("SELECT detail->'interval_seconds' AS cadence FROM component_checks_history WHERE component_id=$1 ORDER BY observed_at",[p.component_id])).rows;
    expect(rows.map(r=>r.cadence)).toEqual([300,300,3600,3600]);
  } finally {await rm(dir,{recursive:true,force:true});}
});
