import {it,expect,vi} from 'vitest';
import {database,page} from './database.ts';
import * as tokens from '../src/api_token.ts';
import * as admins from '../src/admin_identity.ts';
import {observations,verdict,page_freshness} from '../src/freshness.ts';
import {page_series,rollups_for_page} from '../src/daily.ts';
import {import_monitors,type Monitor} from '../src/import.ts';
const {pool}=database();
it('tokens mint roundtrip with underscore-free ident, hashes only, expiry/revocation and last-used semantics',async()=>{
 const token=await tokens.create(pool,'test','admin',null,'cli',null);
 expect(token.row.ident).toMatch(/^[a-f0-9]{16}$/);expect(token.row).not.toHaveProperty('secret_hash');
 const [ident,secret]=tokens.parse_token(token.token)!;expect(secret).toHaveLength(43);
 const stored=(await pool.query('SELECT secret_hash,last_used_at FROM api_tokens WHERE ident=$1',[ident])).rows[0];
 expect(stored.secret_hash).toBe(tokens.sha256_hex(secret));expect(stored.last_used_at).toBeNull();
 expect(await tokens.verify(pool,token.token)).toEqual({ident,scope:'admin',page_id:null});
 expect((await pool.query('SELECT last_used_at FROM api_tokens WHERE ident=$1',[ident])).rows[0].last_used_at).not.toBeNull();
 expect(await tokens.verify(pool,token.token+'wrong')).toBeNull();expect(await tokens.verify(pool,'spat_p_no_such')).toBeNull();
 expect(await tokens.revoke(pool,ident,'actor')).toBe('revoked');expect(await tokens.revoke(pool,ident,'other')).toBe('already_revoked');expect(await tokens.revoke(pool,'none','cli')).toBe('not_found');
 expect(await tokens.verify(pool,token.token)).toBeNull();expect((await tokens.list(pool,false)).some(r=>r.ident===ident)).toBe(false);expect((await tokens.list(pool,true)).some(r=>r.ident===ident)).toBe(true);
 const expired=await tokens.create(pool,'expired','read',null,'cli',new Date(0));expect(await tokens.verify(pool,expired.token)).toBeNull();
 const p=await page(pool),scoped=await tokens.create(pool,'scoped','read',p.id,'cli',null);expect((await tokens.verify(pool,scoped.token))?.page_id).toBe(p.id);
 for(let i=0;i<200;i++){const t=await tokens.create(pool,'random','read',null,'test',null);expect(t.row.ident).toMatch(/^[a-f0-9]{16}$/);}
});
it('admin grants bootstrap without overwriting profile and revocation/logout bump session epoch',async()=>{
 expect(await admins.get(pool,'alice')).toBeNull();expect(await admins.grant_admin(pool,'alice')).toBe(true);
 expect(await admins.upsert_from_login(pool,'alice','a@x.test','Alice')).toEqual({user_id:'alice',email:'a@x.test',name:'Alice',is_admin:true,session_epoch:0});
 expect(await admins.grant_admin(pool,'alice')).toBe(false);expect((await admins.get(pool,'alice'))?.email).toBe('a@x.test');
 await admins.set_admin(pool,'alice',false);expect(await admins.get(pool,'alice')).toMatchObject({is_admin:false,session_epoch:1});
 expect(await admins.bump_session_epoch(pool,'alice')).toBe(2);await expect(admins.bump_session_epoch(pool,'absent')).rejects.toMatchObject({code:'RowNotFound'});
 await admins.upsert_from_login(pool,'bob',null,null);await admins.set_admin(pool,'alice',true);expect((await admins.list(pool)).map(u=>u.user_id)).toEqual(['alice','bob']);
});
it('enabled sources without history stay visible and incomplete; disabled sources do not count',async()=>{
 const f=await page(pool);let observed=await observations(pool,f.id);expect(observed).toHaveLength(1);expect(observed[0].latest_observed_at).toBeNull();
 expect(verdict(observed,new Date())).toMatchObject({freshness:'unknown',observations_incomplete:true,data_current_through:null});
 await pool.query('UPDATE status_sources SET enabled=false WHERE id=$1',[f.source_id]);
 expect(await observations(pool,f.id)).toEqual([]);expect(await page_freshness(pool,f.id)).toMatchObject({freshness:'unknown',observations_incomplete:false,active_components:0});
});
it('freshness ages with data rather than render; newest enabled source wins for a component',async()=>{
 const f=await page(pool),at=new Date('2026-10-01T12:00:00Z');
 await pool.query("INSERT INTO component_checks_history (source_id,component_id,page_id,status,observed_at) VALUES ($1,$2,$3,'major_outage',$4)",[f.source_id,f.component_id,f.id,at]);
 const first=await observations(pool,f.id);expect(verdict(first,new Date(+at+30000)).freshness).toBe('current');expect(verdict(await observations(pool,f.id),new Date(+at+181000)).freshness).toBe('stale');expect(first[0].latest_observed_at).toEqual(at);
 const second=(await pool.query("INSERT INTO status_sources (page_id,component_id,kind,interval_seconds) VALUES ($1,$2,'http',600) RETURNING id",[f.id,f.component_id])).rows[0].id;
 await pool.query("INSERT INTO component_checks_history (source_id,component_id,page_id,status,observed_at) VALUES ($1,$2,$3,'operational',$4)",[second,f.component_id,f.id,new Date(+at+10000)]);
 expect((await observations(pool,f.id))[0]).toMatchObject({latest_observed_at:new Date(+at+10000),interval_seconds:60});
});
async function observe(f:Awaited<ReturnType<typeof page>>,from:Date,to:Date,status='operational') {
 await pool.query(`INSERT INTO component_checks_history (source_id,component_id,page_id,status,observed_at)
 SELECT $1,$2,$3,$4,g FROM generate_series($5::timestamptz,$6::timestamptz-interval '1 second',interval '60 seconds') g`,[f.source_id,f.component_id,f.id,status,from,to]);
}
it('daily series from storage retains gaps, problems and partial coverage',async()=>{
 const f=await page(pool),now=new Date('2026-10-01T12:00:00Z');
 await observe(f,new Date('2026-09-26T00:00:00Z'),new Date('2026-09-27T00:00:00Z'));
 await observe(f,new Date('2026-09-28T00:00:00Z'),new Date('2026-09-29T00:00:00Z'));
 await pool.query("UPDATE component_checks_history SET status='degraded' WHERE source_id=$1 AND observed_at='2026-09-28T12:00:00Z'",[f.source_id]);
 await observe(f,new Date('2026-09-29T00:00:00Z'),new Date('2026-09-29T06:00:00Z'));
 const s=(await page_series(pool,f.id,[f.component_id],now,90)).get(f.component_id)!;
 expect(s).toHaveLength(90);expect(s[0].date).toBe('2026-07-04');expect(s.at(-1)?.date).toBe('2026-10-01');
 const on=(date:string)=>s.find(p=>p.date===date)!;
 expect(on('2026-09-26')).toMatchObject({status:'operational',measured:{checks:1440,observed_seconds:86400}});
 expect(on('2026-09-27').status).toBe('unknown');
 expect(on('2026-09-27').measured).toBeNull();
 expect(on('2026-09-28')).toMatchObject({status:'degraded',measured:{operational_checks:1439}});
 expect(on('2026-09-29')).toMatchObject({status:'unknown',measured:{observed_seconds:21600-60+180}});
 expect(s.slice(0,84).every(p=>p.measured===null)).toBe(true);expect(s.filter(p=>p.status==='operational')).toHaveLength(1);
},30000);
it('rollup follows out-of-order insert, carry-in, update, delete and page cascade',async()=>{
 const f=await page(pool),start=new Date('2026-09-20T00:00:00Z'),noon=new Date('2026-09-20T12:00:00Z'),next=new Date('2026-09-21T00:00:00Z');
 const row=async()=>((await pool.query("SELECT checks,observed_seconds FROM component_observation_days WHERE component_id=$1 AND day='2026-09-20'",[f.component_id])).rows[0]??null);
 await observe(f,noon,next);expect(await row()).toEqual({checks:720,observed_seconds:43200});await observe(f,start,noon);expect(await row()).toEqual({checks:1440,observed_seconds:86400});
 await observe(f,new Date(+next+120000),new Date(+next+180000));expect((await pool.query("SELECT observed_seconds FROM component_observation_days WHERE component_id=$1 AND day='2026-09-21'",[f.component_id])).rows[0].observed_seconds).toBe(300);
 await pool.query('DELETE FROM component_checks_history WHERE component_id=$1 AND observed_at >= $2',[f.component_id,noon]);expect(await row()).toEqual({checks:720,observed_seconds:43320});
 await pool.query('DELETE FROM component_checks_history WHERE component_id=$1',[f.component_id]);expect(await row()).toBeNull();
 await observe(f,start,noon);const other=await page(pool);expect((await rollups_for_page(pool,other.id,[f.component_id],next,90)).size).toBe(0);
 await pool.query('DELETE FROM pages WHERE id=$1',[f.id]);expect(await row()).toBeNull();
},30000);
const monitor=(tag:string,name=tag):Monitor=>({tag,name,type:'api',category:'Infra',check:'http',target:'https://x.test/',expect:'custom-eval'});
it('monitor import idempotency, rename by stable tag, group reuse and operator notes',async()=>{
 const f=await page(pool),m=monitor('stable','Before');
 expect(await import_monitors(pool,f.id,[m])).toMatchObject({components_created:1,components_updated:0,sources_set:1,eval_unsupported:1});
 const component=async()=>((await pool.query("SELECT c.id,c.name,c.description FROM components c JOIN status_sources s ON s.component_id=c.id WHERE s.config->>'_kener_tag'='stable' AND c.page_id=$1",[f.id])).rows[0]);
 const before=await component();expect(before.description).toBe('import: unsupported eval — verify manually');
 expect(await import_monitors(pool,f.id,[m])).toMatchObject({components_created:0,components_updated:1,sources_set:1});
 await pool.query("UPDATE components SET description='operator note' WHERE id=$1",[before.id]);await import_monitors(pool,f.id,[{...m,name:'After',expect:null}]);expect(await component()).toEqual({id:before.id,name:'After',description:'operator note'});
 expect((await pool.query('SELECT count(*)::int AS n FROM component_groups WHERE page_id=$1',[f.id])).rows[0].n).toBe(1);
 expect(await import_monitors(pool,f.id,[{...m,type:'group'},{...m,check:'ping'}])).toMatchObject({groups_skipped:1,skipped_unsupported:1,sources_set:0});
});
it('monitor import reuses a group created concurrently and on later imports', async () => {
  const f = await page(pool);
  const creator = await pool.connect();
  let imported: ReturnType<typeof import_monitors> | undefined;
  try {
    await creator.query('BEGIN');
    const { rows: [group] } = await creator.query(
      "INSERT INTO component_groups (page_id, name) VALUES ($1, 'Infra') RETURNING id, pg_backend_pid() AS pid",
      [f.id],
    );
    imported = import_monitors(pool, f.id, [monitor('concurrent')]);
    // The uncommitted group is invisible to the importer's SELECT. Wait for
    // its insert to contend on the unique key before committing the creator.
    await vi.waitFor(async () => {
      const { rows: [row] } = await pool.query(
        'SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))) AS waiting',
        [group.pid],
      );
      expect(row.waiting).toBe(true);
    });
    await creator.query('COMMIT');
    expect(await imported).toMatchObject({ components_created: 1 });
    expect(await import_monitors(pool, f.id, [monitor('concurrent')])).toMatchObject({ components_updated: 1 });

    const { rows } = await pool.query(
      "SELECT group_id FROM components WHERE page_id=$1 AND name='concurrent'",
      [f.id],
    );
    expect(rows).toEqual([{ group_id: group.id }]);
  } finally {
    await creator.query('ROLLBACK');
    creator.release();
    await imported?.catch(() => {});
  }
});

it('monitor reimport updates exactly one legacy duplicate on its page', async () => {
  const f = await page(pool), other = await page(pool);
  const m = monitor('duplicate');
  await import_monitors(pool, f.id, [m]);
  await import_monitors(pool, other.id, [m]);
  await pool.query(`
    INSERT INTO status_sources (page_id, component_id, kind, config)
    SELECT page_id, component_id, kind, config FROM status_sources
    WHERE page_id=$1 AND config->>'_kener_tag'=$2`, [f.id, m.tag]);

  const sources = async () => (await pool.query(`
    SELECT id, page_id, component_id, interval_seconds FROM status_sources
    WHERE config->>'_kener_tag'=$1 ORDER BY id`, [m.tag])).rows;
  const before = await sources();
  expect(before.filter(row => row.page_id === f.id)).toHaveLength(2);
  expect(await import_monitors(pool, f.id, [{ ...m, name: 'Renamed', interval_s: 300 }]))
    .toMatchObject({ components_created: 0, components_updated: 1, sources_set: 1 });
  const after = await sources();
  const changed = after.filter(row => row.interval_seconds === 300);
  expect(changed).toHaveLength(1);
  expect(changed[0].page_id).toBe(f.id);
  expect(after.map(row => ({ ...row, interval_seconds: 60 }))).toEqual(before);
});

it('domain transactions on a pinned client preserve an enclosing transaction and roll back a failed nested write',async()=>{
 const {tx}=await import('../src/db.ts');
 const client=await pool.connect();
 try {
  await client.query('BEGIN');
  await import_monitors(client,(await page(pool)).id,[{...monitor('nested'),expect:null}]);
  await client.query('ROLLBACK');
  expect((await pool.query("SELECT id FROM status_sources WHERE config->>'_kener_tag'='nested'")).rows).toEqual([]);
  await tx(pool,async conn=>{
   await admins.grant_admin(conn,'outer');
   await expect(tx(conn,async inner=>{await admins.grant_admin(inner,'inner');throw Error('abort nested');})).rejects.toThrow('abort nested');
   expect(await admins.get(conn,'inner')).toBeNull();expect(await admins.get(conn,'outer')).not.toBeNull();
  });
  expect(await admins.get(pool,'outer')).not.toBeNull();
 }finally{client.release();}
});
