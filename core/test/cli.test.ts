import {execFileSync,spawnSync} from 'node:child_process';
import {it,expect} from 'vitest';
import {run,parse_when,parse_rfc3339,fmt_ts,truncate,type IO} from '../src/bin/status-admin.ts';
const cli=new URL('../src/bin/status-admin.ts',import.meta.url);
const output=()=>{let out='',err='';return {io:{out:(s:string)=>{out+=s;},err:(s:string)=>{err+=s;}} satisfies IO,get out(){return out;},get err(){return err;}};};
it('help runs through Node type stripping without database config',()=>{
 const env={...process.env};delete env.DATABASE_URL;
 const result=execFileSync(process.execPath,['--experimental-strip-types',cli.pathname,'--help'],{env,encoding:'utf8'});expect(result).toContain('--scope read --page <uuid|slug>');for(const group of ['token create','admin grant','migrate revert','import-kener-maintenance','import-kener-history','import-monitors'])expect(result).toContain(group);
});
it.each([
 [[], 'status-admin — headless admin'],[['wat'],"unknown command group 'wat'"],
 [['token'],'usage: status-admin token <create|list|revoke>'],[['token','wat'],"unknown 'token' subcommand 'wat'"],
 [['token','create'],'--name is required'],[['token','create','--name','n'],'--scope is required (read|admin|incident:write)'],
 [['token','create','--name'],'--name needs a value'],[['token','create','--scope','owner'],"invalid scope 'owner' (read|admin|incident:write)"],
 [['token','create','--wat'],"unknown flag for 'token create': --wat"],
 [['token','list','--wat'],"unknown flag for 'token list': --wat"],
 [['token','revoke'],'usage: status-admin token revoke <ident>'],[['token','revoke','--actor'],'--actor needs a value'],[['token','revoke','--wat'],"unknown flag for 'token revoke': --wat"],
 [['admin'],'usage: status-admin admin <grant|revoke|list>'],[['admin','grant'],'usage: status-admin admin grant <subject>'],[['admin','revoke'],'usage: status-admin admin revoke <subject>'],[['admin','wat'],"unknown 'admin' subcommand 'wat'"],
 [['import-kener-maintenance'],'--file is required'],[['import-kener-maintenance','--file','f'],'--page is required'],
 [['import-kener-maintenance','--file'],'--file needs a path'],[['import-kener-maintenance','--page'],'--page needs a slug'],[['import-kener-maintenance','--map'],'--map needs tag=component'],[['import-kener-maintenance','--as-of'],'--as-of needs an RFC3339 instant'],
 [['import-kener-maintenance','--file','f','--page','p','--as-of','2026-10-01T00:00:00Z'],'--as-of is only accepted with --dry-run'],
 [['import-kener-maintenance','--as-of','bad'],"--as-of 'bad' is not RFC3339"],
 [['import-monitors'],'usage: import-monitors <inventory.json>'],[['import-monitors','f','--page-slug'],'--page-slug needs a value'],[['import-monitors','f','--page-name'],'--page-name needs a value'],[['import-monitors','f','--wat'],'unknown argument: --wat'],
] as Array<[string[],string]>)('CLI rejects %j with a clear error',(args,error)=>expect(run(args,output().io)).rejects.toThrow(error));
const mint=['token','create','--name','agent','--scope','incident:write'];
it.each([
 [[], 'incident:write requires --page'],
 [['--page',''], 'incident:write requires --page'],
 [['--page'], '--page needs a value'],
 [['--page','--reporter-name','SRE'], '--page needs a value'],
 [['--page','isolated','--reporter-agent-id','agent'], 'must be supplied together'],
 [['--page','isolated','--reporter-name','SRE'], 'must be supplied together'],
 [['--page','isolated','--reporter-agent-id'], '--reporter-agent-id needs a value'],
 [['--page','isolated','--reporter-name'], '--reporter-name needs a value'],
 [['--page','isolated','--reporter-agent-id',' ','--reporter-name','SRE'], 'reporter fields must not be empty'],
 [['--page','isolated','--reporter-agent-id','agent','--reporter-name',''], 'reporter fields must not be empty'],
 [['--page','isolated','--name',' '], '--name must not be empty'],
] as Array<[string[],string]>)('incident token rejects invalid inputs %j before connecting',async(flags,message)=>{
 const captured=output();await expect(run([...mint,...flags],captured.io)).rejects.toThrow(message);expect(captured.out).toBe('');
});
it.each(['read','admin'])('%s rejects reporter options before connecting',async scope=>{
 for(const flags of [['--reporter-agent-id','agent'],['--reporter-name','SRE'],['--reporter-agent-id','agent','--reporter-name','SRE']]) {
  const captured=output();await expect(run(['token','create','--name','n','--scope',scope,...flags],captured.io)).rejects.toThrow('--reporter-* are only accepted with --scope incident:write');expect(captured.out).toBe('');
 }
});
it.each([
 ['admin',['--page','isolated'],'--page is only accepted with --scope read or incident:write'],
 ['read',['--page'],'--page needs a value'],
 ['read',['--page','--expires','2099-01-01'],'--page needs a value'],
 ['read',['--page',''],'--page must not be empty'],
 ['read',['--page',' '],'--page must not be empty'],
 ['read',['--page','isolated','--reporter-agent-id','agent','--reporter-name','SRE'],'--reporter-* are only accepted with --scope incident:write'],
] as Array<[string,string[],string]>)('%s rejects invalid page options %j before connecting',async(scope,flags,message)=>{
 const captured=output();await expect(run(['token','create','--name','n','--scope',scope,...flags],captured.io)).rejects.toThrow(message);expect(captured.out).toBe('');
});
it('expiry parser accepts RFC3339 and UTC dates, refuses invalid or normalized dates',()=>{
 expect(parse_when('2026-12-31')).toEqual(new Date('2026-12-31T00:00:00Z'));expect(parse_when('2026-12-31T23:59:59+03:00')).toEqual(new Date('2026-12-31T20:59:59Z'));
 for(const date of ['bad','2026-02-30','2026-01-01T24:00:00Z','2026-01-01T00:00:00','2026-1-1'])expect(()=>parse_when(date)).toThrow(`--expires '${date}' is not RFC3339 or YYYY-MM-DD`);
 expect(()=>parse_rfc3339('2026-01-01')).toThrow();expect(fmt_ts(new Date('2026-01-01T00:00:00.120Z'))).toBe('2026-01-01T00:00:00.12Z');expect(truncate('abcdefgh',5)).toBe('abcd…');expect(truncate('abc',5)).toBe('abc');
});
it('process errors exit 1 and print a single error prefix',()=>{
 const result=spawnSync(process.execPath,['--experimental-strip-types',cli.pathname,'token','create'],{encoding:'utf8'});expect(result.status).toBe(1);expect(result.stdout).toBe('');expect(result.stderr).toContain('error: --name is required');
});

it.each([
 [[], '--file is required'],
 [['--file','f'], '--page is required'],
 [['--file'], '--file needs a value'],
 [['--file','--page','fleet'], '--file needs a value'],
 [['--page'], '--page needs a value'],
 [['--map'], '--map needs a value'],
 [['--map','invalid'], 'not tag=component'],
 [['--map','a=API','--map','a=Other'], 'mapped twice'],
 [['--map-file'], '--map-file needs a value'],
 [['--until'], '--until needs a value'],
 [['--until','2026-07-28'], 'Timestamp'],
 [['--actor'], '--actor needs a value'],
 [['--wat'], "unknown flag for 'import-kener-history': --wat"],
] as Array<[string[],string]>)('history CLI validates %j before connecting',async(flags,message)=>{
 await expect(run(['import-kener-history',...flags],output().io)).rejects.toThrow(message);
});
