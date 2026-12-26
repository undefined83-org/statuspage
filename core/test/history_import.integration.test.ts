import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {it,expect} from 'vitest';
import {database,page} from './database.ts';
import {BATCH_SIZE,import_history} from '../src/history_import.ts';
import {page_series} from '../src/daily.ts';
import {run_migrations,revert_migrations,REVERT_FLOOR} from '../src/migrate.ts';
const {pool}=database();
const row=(tag='alpha',timestamp:unknown='2026-07-28T12:00:00Z',status='UP',type='REALTIME')=>({monitor_tag:tag,timestamp,status,latency:12,type});
async function fixture(text:string,fn:(file:string)=>Promise<void>) {
  const dir=await mkdtemp(path.join(os.tmpdir(),'history-integration-'));
  try {const file=path.join(dir,'export');await writeFile(file,text);await fn(file);}
  finally {await rm(dir,{recursive:true,force:true});}
}
async function setup(tag='alpha') {
  const p=await page(pool);
  await pool.query(`UPDATE status_sources SET config=jsonb_build_object('_import_tag','kener-import','_kener_tag',$2::text) WHERE id=$1`,[p.source_id,tag]);
  return p;
}
async function count(table='component_checks_history',page_id?:string) {
  return (await pool.query(`SELECT count(*)::int AS n FROM ${table}${page_id?' WHERE page_id=$1':''}`,page_id?[page_id]:[])).rows[0].n as number;
}
it('NDJSON stable mapping, statuses, provenance, epoch seconds/ms, offsets, NO_DATA and unmapped counts',async()=>{
  const p=await setup();
  const data=[row(),row('alpha',1785196800,'down','MANUAL'),row('alpha',1785196801000,'DeGrAdEd','DEFAULT'),
    {...row('alpha','2026-07-28T03:00:02+03:00','maintenance'),latency:null},row('alpha','2026-07-29T12:00:00Z','NO_DATA'),row('missing'),row('missing','2026-07-30T00:00:00Z')];
  await fixture(data.map(r=>JSON.stringify(r)).join('\n'),async file=>{
    const result=await import_history(pool,{file,page:p.slug,actor:'test:history'});
    expect(result).toMatchObject({valid:true,rows_read:7,imported:4,duplicates_skipped:0,overlap_skipped:0,no_data_skipped:1,unmapped:{missing:2}});
    expect(result.mapping).toEqual([{tag:'alpha',source_id:p.source_id,component_id:p.component_id,name:'API'}]);
    expect(result.components).toEqual([{component_id:p.component_id,name:'API',imported:4,first:'2026-07-28T00:00:00.000000Z',last:'2026-07-28T12:00:00.000000Z'}]);
    const rows=(await pool.query('SELECT status,latency_ms,detail FROM component_checks_history WHERE page_id=$1 ORDER BY observed_at',[p.id])).rows;
    expect(rows.map(r=>r.status)).toEqual(['major_outage','degraded','maintenance','operational']);
    expect(rows[0].detail).toEqual({source:'kener-history',kener_type:'MANUAL',interval_seconds:1});expect(rows[2].latency_ms).toBeNull();
    expect(await count('audit_log',p.id)).toBe(1);
    const audit=(await pool.query('SELECT actor,action,entity_type,after FROM audit_log WHERE page_id=$1',[p.id])).rows[0];
    expect(audit).toMatchObject({actor:'test:history',action:'import_history',entity_type:'component',after:{source_id:p.source_id,count:4}});
    expect((await import_history(pool,{file,page:p.slug}))).toMatchObject({imported:0,duplicates_skipped:4,no_data_skipped:1});
    expect(await count('component_checks_history',p.id)).toBe(4);expect(await count('audit_log',p.id)).toBe(1);
  });
});
it('never fills a gap day in rollups or the public series',async()=>{
  const p=await setup();
  await fixture([row(),row('alpha','2026-07-30T12:00:00Z','DOWN'),row('alpha','2026-07-29T12:00:00Z','NO_DATA')].map(r=>JSON.stringify(r)).join('\n'),async file=>{
    await import_history(pool,{file,page:p.slug});
    expect((await pool.query("SELECT day::text FROM component_observation_days WHERE component_id=$1 ORDER BY day",[p.component_id])).rows).toEqual([{day:'2026-07-28'},{day:'2026-07-30'}]);
    const points=(await page_series(pool,p.id,[p.component_id],new Date('2026-07-30T13:00:00Z'),3)).get(p.component_id)!;
    expect(points[1]).toMatchObject({date:'2026-07-29',status:'unknown',measured:null});
    expect(points[2].status).toBe('major_outage');
    // Sparse day partitions share a single bulk INSERT/commit.
    expect(await count('audit_log',p.id)).toBe(1);
  });
});
it('preserves post-cutover rows and excludes timestamps equal to either cutoff',async()=>{
  const p=await setup();
  await pool.query(`INSERT INTO component_checks_history (source_id,component_id,page_id,status,observed_at,detail)
    VALUES ($1,$2,$3,'degraded','2026-10-01T00:00:00Z',NULL),($1,$2,$3,'operational','2026-10-02T00:00:00Z','{"source":"prober"}')`,[p.source_id,p.component_id,p.id]);
  const before=(await pool.query('SELECT * FROM component_checks_history WHERE page_id=$1 ORDER BY observed_at',[p.id])).rows;
  const data=['2026-09-28T00:00:00Z','2026-09-29T00:00:00Z','2026-10-01T00:00:00Z','2026-10-02T00:00:00Z'].map(at=>JSON.stringify(row('alpha',at,'DOWN'))).join('\n');
  await fixture(data,async file=>{
    // until earlier than live observations wins, even expressed with an offset.
    expect(await import_history(pool,{file,page:p.slug,until:'2026-09-29T03:00:00+03:00'})).toMatchObject({imported:1,overlap_skipped:3});
    // A later explicit boundary must not override the earlier live cutover.
    expect(await import_history(pool,{file,page:p.slug,until:'2026-10-03T00:00:00Z'})).toMatchObject({imported:1,duplicates_skipped:1,overlap_skipped:2});
    expect(await import_history(pool,{file,page:p.slug})).toMatchObject({imported:0,duplicates_skipped:2,overlap_skipped:2});
    const after=(await pool.query("SELECT * FROM component_checks_history WHERE page_id=$1 AND detail->>'source' IS DISTINCT FROM 'kener-history' ORDER BY observed_at",[p.id])).rows;
    expect(after).toEqual(before);
  });
});
it('CSV accepts tag alias, nullable latency, quoted type and distinct microsecond timestamps',async()=>{
  const p=await setup();
  await fixture('tag,timestamp,status,latency,type\r\nalpha,2026-07-28T00:00:00.123456Z,up,,"REALTIME, ""quoted"""\r\nalpha,2026-07-28T00:00:00.123457Z,down,4.9,DEFAULT\r\n',async file=>{
    expect(await import_history(pool,{file,page:p.slug})).toMatchObject({rows_read:2,imported:2});
    const rows=(await pool.query('SELECT latency_ms,detail FROM component_checks_history WHERE page_id=$1 ORDER BY observed_at',[p.id])).rows;
    expect(rows[0]).toEqual({latency_ms:null,detail:{source:'kener-history',kener_type:'REALTIME, "quoted"',interval_seconds:1}});expect(rows[1].latency_ms).toBe(4);
    expect(await import_history(pool,{file,page:p.slug})).toMatchObject({imported:0,duplicates_skipped:2});
  });
});
it('explicit component mappings accept imported tag, exact name and UUID without changing sources',async()=>{
  for(const key of ['alpha','API','uuid']) {
    const p=await setup();
    const before=(await pool.query('SELECT * FROM status_sources WHERE page_id=$1',[p.id])).rows;
    await fixture(JSON.stringify(row('legacy')),async file=>{
      expect(await import_history(pool,{file,page:p.slug,mapping:new Map([['legacy',key==='uuid'?p.component_id:key]])})).toMatchObject({imported:1,unmapped:{}});
      expect((await pool.query('SELECT * FROM status_sources WHERE page_id=$1',[p.id])).rows).toEqual(before);
    });
  }
});
it('automatic mapping requires both importer markers; ambiguity and cross-page maps cannot write',async()=>{
  const p=await page(pool),other=await setup();
  await pool.query(`UPDATE status_sources SET config='{"_kener_tag":"alpha"}' WHERE id=$1`,[p.source_id]);
  await fixture(JSON.stringify(row()),async file=>{
    expect(await import_history(pool,{file,page:p.slug})).toMatchObject({imported:0,unmapped:{alpha:1}});
    await expect(import_history(pool,{file,page:p.slug,mapping:new Map([['alpha',other.component_id]])})).rejects.toMatchObject({code:'ComponentKey'});
    await pool.query(`INSERT INTO status_sources (component_id,page_id,kind,config)
      SELECT component_id,page_id,kind,'{}' FROM status_sources WHERE id=$1`,[p.source_id]);
    await expect(import_history(pool,{file,page:p.slug,mapping:new Map([['alpha','API']])})).rejects.toMatchObject({code:'SourceMapping'});
    expect(await count('component_checks_history',p.id)).toBe(0);
  });
});
it('late bad status rejects the whole export before writes; dry-run reports validation problems',async()=>{
  const p=await setup(),good=JSON.stringify(row());
  await fixture((good+'\n').repeat(BATCH_SIZE+1)+JSON.stringify(row('missing',1785196800,'UNKNOWN')),async file=>{
    await expect(import_history(pool,{file,page:p.slug,migrate:true})).rejects.toMatchObject({code:'Status',line:BATCH_SIZE+2});
    expect(await count('component_checks_history',p.id)).toBe(0);expect(await count('audit_log',p.id)).toBe(0);
    const result=await import_history(pool,{file,page:p.slug,dry_run:true});
    expect(result).toMatchObject({valid:false,rows_read:BATCH_SIZE+2,invalid:1,imported:1,duplicates_skipped:BATCH_SIZE});
    expect(result.validation_errors[0]).toMatchObject({code:'Status',line:BATCH_SIZE+2});
    expect(await count('component_checks_history',p.id)).toBe(0);expect(await count('audit_log',p.id)).toBe(0);
  });
},30000);
it('multiple chunks deduplicate within/across batches and dry run leaves rollups/audits unchanged',async()=>{
  const p=await setup();
  const rows=Array.from({length:BATCH_SIZE+1},(_,i)=>row('alpha',1785196800000+i,'UP'));
  rows.push(rows[0]);
  await fixture(rows.map(r=>JSON.stringify(r)).join('\n'),async file=>{
    const preview=await import_history(pool,{file,page:p.slug,dry_run:true});
    expect(preview).toMatchObject({imported:BATCH_SIZE+1,duplicates_skipped:1});
    expect(await count('component_checks_history',p.id)).toBe(0);expect(await count('component_observation_days',p.id)).toBe(0);expect(await count('audit_log',p.id)).toBe(0);
    const applied=await import_history(pool,{file,page:p.slug});expect(applied.components).toEqual(preview.components);
    expect(applied).toMatchObject({imported:BATCH_SIZE+1,duplicates_skipped:1});
    expect(await count('audit_log',p.id)).toBe(2);
    expect(await import_history(pool,{file,page:p.slug,dry_run:true})).toMatchObject({imported:0,duplicates_skipped:BATCH_SIZE+2});
    expect(await import_history(pool,{file,page:p.slug})).toMatchObject({imported:0,duplicates_skipped:BATCH_SIZE+2});
  });
},30000);
it('completed chunks and their audits survive a later chunk failure, then resume idempotently',async()=>{
  const p=await setup(),rows=Array.from({length:BATCH_SIZE+1},(_,i)=>row('alpha',1785196800000+i));
  await pool.query(`CREATE FUNCTION history_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.page_id='${p.id}' AND NEW.observed_at='2026-07-28T00:00:10Z'::timestamptz THEN RAISE EXCEPTION 'synthetic chunk failure'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER history_test_fail BEFORE INSERT ON component_checks_history FOR EACH ROW EXECUTE FUNCTION history_test_fail()`);
  try {
    await fixture(rows.map(r=>JSON.stringify(r)).join('\n'),async file=>{
      await expect(import_history(pool,{file,page:p.slug})).rejects.toThrow('synthetic chunk failure');
      expect(await count('component_checks_history',p.id)).toBe(BATCH_SIZE);expect(await count('audit_log',p.id)).toBe(1);
      await pool.query('DROP TRIGGER history_test_fail ON component_checks_history; DROP FUNCTION history_test_fail()');
      expect(await import_history(pool,{file,page:p.slug})).toMatchObject({imported:1,duplicates_skipped:BATCH_SIZE});
      expect(await count('audit_log',p.id)).toBe(2);
    });
  } finally {await pool.query('DROP TRIGGER IF EXISTS history_test_fail ON component_checks_history; DROP FUNCTION IF EXISTS history_test_fail()');}
},30000);
it('0011 reverts and reapplies without deleting history or changing the rollback floor',async()=>{
  const p=await setup();
  await fixture(JSON.stringify(row()),async file=>{
    await import_history(pool,{file,page:p.slug});
    const before=(await pool.query('SELECT * FROM component_checks_history WHERE page_id=$1',[p.id])).rows;
    await revert_migrations(pool,10);
    try {
      expect(REVERT_FLOOR).toBe(5);
      expect((await pool.query("SELECT to_regclass('cch_kener_history_source_observed_idx') AS idx")).rows[0].idx).toBeNull();
      expect((await pool.query('SELECT * FROM component_checks_history WHERE page_id=$1',[p.id])).rows).toEqual(before);
    } finally {await run_migrations(pool);}
    expect(await import_history(pool,{file,page:p.slug})).toMatchObject({imported:0,duplicates_skipped:1});
  });
});
