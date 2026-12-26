import {spawn} from 'node:child_process';
import {readFile,writeFile,mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {it,expect} from 'vitest';
import {database,page} from './database.ts';
import * as tokens from '../src/api_token.ts';
import {run_migrations,load_migrations} from '../src/migrate.ts';
const {pool,url}=database();
const cli=new URL('../src/bin/status-admin.ts',import.meta.url).pathname;
function command(args:string[]) {
 return new Promise<{status:number|null,out:string,err:string}>((resolve,reject)=>{
  const child=spawn(process.execPath,['--experimental-strip-types',cli,...args],{env:{...process.env,DATABASE_URL:url}});let out='',err='';
  child.stdout.on('data',s=>{out+=s;});child.stderr.on('data',s=>{err+=s;});child.on('error',reject);child.on('close',status=>resolve({status,out,err}));
 });
}
it('every token/admin subcommand works through an actual Node process',async()=>{
 let r=await command(['token','list']);expect(r.status).toBe(0);expect(r.out).toBe('(no tokens)\n');
 r=await command(['token','create','--name','monitor','--scope','read','--expires','2099-01-01','--actor','test']);expect(r.status,r.err).toBe(0);expect(r.out).toContain("Created token 'monitor'");expect(r.out).toContain('2099-01-01T00:00:00Z');
 const token=/spat_p_([a-f0-9]{16})_([A-Za-z0-9_-]+)/.exec(r.out)!;expect(token).not.toBeNull();
 r=await command(['token','list']);expect(r.out).toContain(token[1]);expect(r.out).not.toContain(token[2]);expect(r.out).toContain('active');
 r=await command(['token','revoke',token[1],'--actor','test']);expect(r.status,r.err).toBe(0);expect(r.out).toBe(`Revoked token '${token[1]}'.\n`);
 r=await command(['token','revoke',token[1]]);expect(r.out).toContain('was already revoked');expect((await command(['token','list'])).out).toBe('(no tokens)\n');expect((await command(['token','list','--all'])).out).toContain('revoked');expect((await command(['token','revoke','absent'])).status).toBe(1);
 r=await command(['admin','list']);expect(r.out).toBe('(no admin identities)\n');r=await command(['admin','grant','bootstrap']);expect(r.status,r.err).toBe(0);expect(r.out).toContain('new identity created');expect((await command(['admin','grant','bootstrap'])).out).toBe("Granted admin to 'bootstrap'.\n");expect((await command(['admin','list'])).out).toContain('bootstrap');
 expect((await command(['admin','revoke','bootstrap'])).out).toContain('any live session is killed immediately');expect((await pool.query("SELECT is_admin,session_epoch FROM admin_users WHERE user_id='bootstrap'")).rows[0]).toEqual({is_admin:false,session_epoch:1});
},30000);
it('incident writer resolves existing page UUIDs/slugs and stores fixed reporter with only a secret hash',async()=>{
 const p=await page(pool),reporter={agentId:'sre-agent',name:'SRE'};
 for(const target of [p.id.toUpperCase(),p.slug]) {
  const r=await command(['token','create','--name','incident writer','--scope','incident:write','--page',target,'--reporter-agent-id',reporter.agentId,'--reporter-name',reporter.name,'--actor','test:operator','--expires','2099-01-01']);
  // Avoid including captured stdout (which contains the secret) in failure messages.
  expect(r.status,r.err).toBe(0);const matches=[...r.out.matchAll(/spat_p_([a-f0-9]{16})_([A-Za-z0-9_-]+)/g)];expect(matches.length).toBe(1);
  const [,ident,secret]=matches[0];
  const row=(await pool.query('SELECT * FROM api_tokens WHERE ident=$1',[ident])).rows[0];
  expect(row).toMatchObject({scope:'incident:write',page_id:p.id,reporter,created_by:'test:operator',secret_hash:tokens.sha256_hex(secret),expires_at:new Date('2099-01-01T00:00:00Z')});
  expect((await tokens.verify(pool,matches[0][0]))?.scope).toBe('incident:write');
  expect((await command(['token','list'])).out.includes(secret)).toBe(false);
 }
 const unbound=await command(['token','create','--name','external writer','--scope','incident:write','--page',p.slug]);expect(unbound.status,unbound.err).toBe(0);
 expect((await pool.query("SELECT reporter FROM api_tokens WHERE name='external writer'")).rows[0].reporter).toBeNull();
 const count=Number((await pool.query('SELECT count(*) FROM api_tokens')).rows[0].count);
 for(const target of ['nonexistent-page','11111111-1111-1111-1111-111111111111','all']) {
  const r=await command(['token','create','--name','invalid','--scope','incident:write','--page',target]);expect(r.status).toBe(1);expect(r.err).toContain('no page found');expect(r.out).toBe('');
 }
 expect(Number((await pool.query('SELECT count(*) FROM api_tokens')).rows[0].count)).toBe(count);
},30000);
it('read token resolves page UUIDs/slugs without reporter authority and preserves unbound reads',async()=>{
 const p=await page(pool);
 for(const target of [p.id.toUpperCase(),p.slug]) {
  const r=await command(['token','create','--name','page reader','--scope','read','--page',target,'--actor','test:reader','--expires','2099-01-01']);
  expect(r.status,r.err).toBe(0);const matches=[...r.out.matchAll(/spat_p_([a-f0-9]{16})_([A-Za-z0-9_-]+)/g)];expect(matches.length).toBe(1);
  const [,ident,secret]=matches[0];
  const row=(await pool.query('SELECT * FROM api_tokens WHERE ident=$1',[ident])).rows[0];
  expect(row).toMatchObject({scope:'read',page_id:p.id,reporter:null,created_by:'test:reader',secret_hash:tokens.sha256_hex(secret),expires_at:new Date('2099-01-01T00:00:00Z')});
  expect(await tokens.verify(pool,matches[0][0])).toEqual({ident,scope:'read',page_id:p.id});
  expect(r.out.includes('not yet accepted')).toBe(false);
  expect((await command(['token','list'])).out.includes(secret)).toBe(false);
 }
 const unbound=await command(['token','create','--name','unbound reader','--scope','read']);expect(unbound.status,unbound.err).toBe(0);
 expect((await pool.query("SELECT page_id,reporter FROM api_tokens WHERE name='unbound reader'")).rows[0]).toEqual({page_id:null,reporter:null});
 expect(unbound.out.includes('not yet accepted')).toBe(true);
 const count=Number((await pool.query('SELECT count(*) FROM api_tokens')).rows[0].count);
 for(const target of ['nonexistent-page','11111111-1111-1111-1111-111111111111','all']) {
  const r=await command(['token','create','--name','invalid reader','--scope','read','--page',target]);expect(r.status).toBe(1);expect(r.err).toContain('no page found');expect(r.out).toBe('');
 }
 expect(Number((await pool.query('SELECT count(*) FROM api_tokens')).rows[0].count)).toBe(count);
},30000);
it('migration status/revert never auto-upgrade first; argument errors and rollback floor survive CLI',async()=>{
 const latest=(await load_migrations()).filter(m=>m.direction==='up').at(-1)!.version;
 expect((await command(['migrate','status'])).out).toContain(`this binary embeds up to ${latest}; revert floor is 5`);
 const reverted=await command(['migrate','revert','--to','5']);expect(reverted.status,reverted.err).toBe(0);expect(reverted.out).toBe('Reverted to migration 5.\n');expect((await pool.query('SELECT max(version)::int AS n FROM _sqlx_migrations')).rows[0].n).toBe(5);
 expect((await command(['migrate','status'])).out).not.toContain('   9  recurring maintenance');
 expect((await command(['migrate','revert','--to','3'])).err).toContain('cannot revert to version 3');
 for(const [args,message] of [[['revert','--to'],'--to needs a version'],[['revert','--to','x'],'--to must be an integer version'],[['revert','--wat'],"unknown flag for 'migrate revert': --wat"],[['revert'],'usage: status-admin migrate revert --to <version>'],[['wat'],'usage: status-admin migrate <status|revert --to <version>>']] as Array<[string[],string]>)expect((await command(['migrate',...args])).err).toContain(message);
 await run_migrations(pool);
},30000);
it('both imports run with repeated map flags/map file and dry-run refusal leaves no writes',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'core-cli-'));
 try {
  const inventory=path.join(dir,'monitors.json'),exported=path.join(dir,'maintenance.json'),map=path.join(dir,'mapping.txt');
  await writeFile(inventory,JSON.stringify([{tag:'alpha',name:'Alpha',type:'api',check:'http',target:'https://x.test/'},{tag:'beta',name:'Beta',type:'api',check:'http',target:'https://x.test/'}]));await writeFile(exported,await readFile(new URL('./fixtures/kener_maintenance_fixture.json',import.meta.url),'utf8'));await writeFile(map,'beta=Beta\n');
  let r=await command(['import-monitors',inventory,'--page-slug','fixture','--page-name','Fixture']);expect(r.status,r.err).toBe(0);expect(r.out).toContain('2 components created');
  r=await command(['import-monitors',inventory,'--page-slug','fixture']);expect(r.status,r.err).toBe(0);expect(r.out).toContain('0 components created, 2 updated');
  const flags=['import-kener-maintenance','--file',exported,'--page','fixture','--map','alpha=Alpha','--dry-run','--as-of','2026-10-01T12:00:00Z'];
  r=await command(flags);expect(r.status).toBe(1);expect(r.out).toContain('APPLY WOULD REFUSE');expect(r.err).toContain('unmapped monitor tags: beta');
  r=await command([...flags,'--map-file',map]);expect(r.status,r.err).toBe(0);expect(r.out).toContain('events   19 = 15 + 0 + 4');expect((await pool.query('SELECT count(*)::int AS n FROM maintenances')).rows[0].n).toBe(0);
  r=await command(['import-kener-maintenance','--file',exported,'--page','fixture','--map','alpha=Alpha','--map-file',map,'--actor','test']);expect(r.status,r.err).toBe(0);expect(r.out).toContain('import-kener-maintenance: applied');expect((await pool.query('SELECT count(*)::int AS n FROM maintenances')).rows[0].n).toBe(3);
 }finally{await rm(dir,{recursive:true});}
},30000);
it('history CLI supports repeated maps, mapping files, dry run, until and actor',async()=>{
 const p=await page(pool),dir=await mkdtemp(path.join(os.tmpdir(),'core-cli-history-'));
 try {
  await pool.query(`UPDATE status_sources SET config='{"_import_tag":"kener-import","_kener_tag":"gitlab"}' WHERE id=$1`,[p.source_id]);
  const file=path.join(dir,'history.csv'),map=path.join(dir,'mapping.txt');
  await writeFile(file,'monitor_tag,timestamp,status,latency,type\ngitlab,2026-07-28T00:00:00Z,UP,,REALTIME\nlegacy,2026-07-28T01:00:00Z,DOWN,20,MANUAL\nother,2026-07-28T02:00:00Z,UP,3,DEFAULT\n');
  await writeFile(map,'# same syntax as maintenance\nother=gitlab\n');
  const args=['import-kener-history','--file',file,'--page',p.slug,'--map','gitlab=gitlab','--map','legacy=gitlab','--map-file',map,'--until','2026-07-28T02:00:00Z','--actor','test:cli-history'];
  let r=await command([...args,'--dry-run']);expect(r.status,r.err).toBe(0);expect(r.out).toContain('DRY RUN');expect(r.out).toContain('"imported": 2');expect(r.out).toContain('"overlap_skipped": 1');
  expect((await pool.query('SELECT count(*)::int AS n FROM component_checks_history WHERE page_id=$1',[p.id])).rows[0].n).toBe(0);
  r=await command(args);expect(r.status,r.err).toBe(0);expect(r.out).toContain('"imported": 2');
  expect((await pool.query('SELECT DISTINCT actor FROM audit_log WHERE page_id=$1',[p.id])).rows).toEqual([{actor:'test:cli-history'}]);
  r=await command(args);expect(r.status,r.err).toBe(0);expect(r.out).toContain('"duplicates_skipped": 2');
  await writeFile(file,'{"tag":"gitlab","timestamp":1785196800,"status":"BOGUS"}\n');
  r=await command(args);expect(r.status).toBe(1);expect(r.err).toContain('Status at line 1');
  r=await command([...args,'--dry-run']);expect(r.status,r.err).toBe(0);expect(r.out).toContain('"valid": false');
 }finally{await rm(dir,{recursive:true});}
},30000);
