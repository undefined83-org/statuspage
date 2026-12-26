#!/usr/bin/env node
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {createPool,type Queryable} from '../db.ts';
import {run_migrations,revert_migrations,load_migrations,REVERT_FLOOR} from '../migrate.ts';
import * as tokens from '../api_token.ts';
import {parse_rfc3339,parse_when} from '../when.ts';
export {parse_rfc3339,parse_when};
import * as admins from '../admin_identity.ts';
import * as maintenance_import from '../maintenance_import.ts';
import * as history_import from '../history_import.ts';
import {import_monitors,parse_monitors} from '../import.ts';

export const USAGE=`status-admin — headless admin for status-page

  token create --name <n> --scope <read|admin> [--expires <rfc3339|YYYY-MM-DD>] [--actor <who>]
  token create --name <n> --scope read --page <uuid|slug> [--expires <rfc3339|YYYY-MM-DD>] [--actor <who>]
  token create --name <n> --scope incident:write --page <uuid|slug> [--reporter-agent-id <id> --reporter-name <name>] [--expires <rfc3339|YYYY-MM-DD>] [--actor <who>]
  token list [--all]
  token revoke <ident> [--actor <who>]
  admin grant  <subject>
  admin revoke <subject>
  admin list
  migrate status
  migrate revert --to <version>    (stop the api and prober first)
  import-kener-maintenance --file <export.json> --page <slug> [--map <tag>=<component>]... [--map-file <file>] [--dry-run [--as-of <rfc3339>]] [--actor <who>]
                                   (docs/KENER-MAINTENANCE-IMPORT.md)
  import-kener-history --file <export.ndjson|csv> --page <slug> [--map <tag>=<component>]... [--map-file <file>] [--until <rfc3339>] [--dry-run] [--actor <who>]
                                   (docs/KENER-HISTORY-IMPORT.md)
  import-monitors <inventory.json> [--page-slug SLUG] [--page-name NAME]

Env: DATABASE_URL (required).`;
export interface IO {out:(text:string)=>void;err:(text:string)=>void}
const stdio:IO={out:text=>process.stdout.write(text),err:text=>process.stderr.write(text)};
function fail(message:string):never {throw Error(message);}
async function context<T>(label:string,fn:()=>T|Promise<T>):Promise<T> {
  try{return await fn();}catch(cause){throw new Error(label,{cause});}
}
function error_message(error:unknown):string {
  if(!(error instanceof Error))return String(error);
  return error.cause===undefined?error.message:`${error.message}: ${error_message(error.cause)}`;
}
export function fmt_ts(date:Date):string{return date.toISOString().replace(/\.000Z$/,'Z').replace(/(\.\d*?[1-9])0+Z$/,'$1Z');}
// Count UTF-8 bytes like Rust, while avoiding Rust's panic inside a code point.
export function truncate(s:string,max:number):string {
  if(Buffer.byteLength(s)<=max)return s;
  let out='';for(const ch of s){if(Buffer.byteLength(out+ch)>Math.max(0,max-1))break;out+=ch;}return out+'…';
}
async function with_db<T>(migrate:boolean,fn:(db:Queryable)=>Promise<T>):Promise<T> {
  const url=process.env.DATABASE_URL??fail('DATABASE_URL must be set'),pool=createPool(url,{statementTimeoutMs:0});
  try {
    try{await pool.query('SELECT 1');}catch(error){throw new Error('connect',{cause:error});}
    if(migrate){try{await run_migrations(pool);}catch(error){throw new Error('migrate',{cause:error});}}
    return await fn(pool);
  }finally{await pool.end();}
}
export async function run(args:string[],io:IO=stdio):Promise<void> {
  const [group,...rest]=args;
  const print=(s='')=>io.out(s+'\n');
  if(!group)fail(USAGE);
  if(['-h','--help','help'].includes(group)){print(USAGE);return;}
  if(group==='migrate') {
    await with_db(false,async db=>{
      const [sub,...flags]=rest;
      if(sub==='status') {
        const {rows}=await context('read _sqlx_migrations',()=>db.query('SELECT version,description FROM _sqlx_migrations ORDER BY version'));
        for(const r of rows)print(`${String(r.version).padStart(4)}  ${r.description}`);
        const latest=(await load_migrations()).reduce((a,m)=>m.version>a?m.version:a,0n);
        print(`this binary embeds up to ${latest}; revert floor is ${REVERT_FLOOR}`);
      }else if(sub==='revert') {
        let target:bigint|undefined;
        for(let i=0;i<flags.length;i++) {
          const flag=flags[i];if(flag!=='--to')fail(`unknown flag for 'migrate revert': ${flag}`);
          const raw=flags[++i]??fail('--to needs a version');
          if(/^[+-]?\d+$/.exec(raw)?.[0]!==raw)fail('--to must be an integer version');
          target=BigInt(raw);if(target<-(1n<<63n)||target>=(1n<<63n))fail('--to must be an integer version');
        }
        if(target===undefined)fail('usage: status-admin migrate revert --to <version>');
        await revert_migrations(db,target);print(`Reverted to migration ${target}.`);
      }else fail('usage: status-admin migrate <status|revert --to <version>>');
    });return;
  }
  if(group==='token') {
    const [sub,...flags]=rest;if(!sub)fail('usage: status-admin token <create|list|revoke>');
    if(sub==='create') {
      let name:string|undefined,scope:tokens.Scope|undefined,page:string|undefined,expires:Date|null=null,actor='cli';
      let reporter_agent_id:string|undefined,reporter_name:string|undefined;
      for(let i=0;i<flags.length;i++) {
        const flag=flags[i],value=()=>{const raw=flags[++i];return raw===undefined||raw.startsWith('--')?fail(`${flag} needs a value`):raw;};
        switch(flag) {
          case '--name':name=value();break;
          case '--scope':{const raw=value();scope=tokens.parse_scope(raw)??fail(`invalid scope '${raw}' (read|admin|incident:write)`);break;}
          case '--page':page=value();break;
          case '--reporter-agent-id':reporter_agent_id=value();break;
          case '--reporter-name':reporter_name=value();break;
          case '--expires':expires=parse_when(value());break;
          case '--actor':actor=value();break;
          default:fail(`unknown flag for 'token create': ${flag}`);
        }
      }
      if(name===undefined)fail('--name is required');if(scope===undefined)fail('--scope is required (read|admin|incident:write)');
      if(!name.trim())fail('--name must not be empty');
      if(scope==='admin'&&page!==undefined)fail('--page is only accepted with --scope read or incident:write');
      if(scope!=='incident:write'&&(reporter_agent_id!==undefined||reporter_name!==undefined))
        fail('--reporter-* are only accepted with --scope incident:write');
      if(scope==='incident:write'&&(page===undefined||!page.trim()))fail('incident:write requires --page <uuid|slug>');
      if(page!==undefined&&!page.trim())fail('--page must not be empty');
      if((reporter_agent_id===undefined)!==(reporter_name===undefined))fail('--reporter-agent-id and --reporter-name must be supplied together');
      if(reporter_agent_id!==undefined&&(!reporter_agent_id.trim()||!reporter_name!.trim()))fail('reporter fields must not be empty');
      const reporter=reporter_agent_id===undefined?null:{agentId:reporter_agent_id,name:reporter_name!};
      await with_db(true,async db=>{
        let page_id:string|null=null;
        if(page!==undefined) {
          // Comparing the text form avoids a UUID cast failure when the input is a slug.
          const {rows}=await db.query('SELECT id FROM pages WHERE id::text=$1 OR slug=$2',[page.toLowerCase(),page]);
          if(rows.length!==1)fail(rows.length?'--page is ambiguous; use an unambiguous page id or slug':`no page found for --page '${page}'`);
          page_id=rows[0].id;
        }
        const minted=await context('create token',()=>tokens.create(db,name!,scope!,page_id,actor,expires,reporter));
        print(`Created token '${minted.row.name}' (ident ${minted.row.ident})`);print(`  scope:   ${scope}`);
        print(`  page:    ${minted.row.page_id??'all pages'}`);print(`  expires: ${minted.row.expires_at?fmt_ts(minted.row.expires_at):'never'}`);
        print();print('  TOKEN (shown once — store it now):');print(`  ${minted.token}`);
        if(scope==='read'&&!page_id){print();print('  note: read-scope tokens are tracked but not yet accepted by the admin');print('        gate; read-only endpoints land in a later slice.');}
      });return;
    }
    if(sub==='list') {
      let all=false;for(const flag of flags){if(flag==='--all')all=true;else fail(`unknown flag for 'token list': ${flag}`);}
      await with_db(true,async db=>{
        const rows=await context('list tokens',()=>tokens.list(db,all));if(!rows.length){print('(no tokens)');return;}
        print(`${'IDENT'.padEnd(14)}  ${'SCOPE'.padEnd(6)}  ${'NAME'.padEnd(24)}  ${'PAGE'.padEnd(10)}  ${'EXPIRES'.padEnd(20)}  STATE`);
        for(const r of rows) {
          const state=r.revoked_at?`revoked ${fmt_ts(r.revoked_at)}`:r.expires_at&&r.expires_at<=new Date()?'expired':'active';
          print(`${r.ident.padEnd(14)}  ${r.scope.padEnd(6)}  ${truncate(r.name,24).padEnd(24)}  ${(r.page_id??'all').slice(0,10).padEnd(10)}  ${(r.expires_at?fmt_ts(r.expires_at):'never').padEnd(20)}  ${state}`);
        }
      });return;
    }
    if(sub==='revoke') {
      let ident:string|undefined,actor='cli';for(let i=0;i<flags.length;i++){const flag=flags[i];if(flag==='--actor')actor=flags[++i]??fail('--actor needs a value');else if(flag.startsWith('--'))fail(`unknown flag for 'token revoke': ${flag}`);else ident=flag;}
      if(ident===undefined)fail('usage: status-admin token revoke <ident>');
      await with_db(true,async db=>{
        const outcome=await context('revoke',()=>tokens.revoke(db,ident!,actor));
        if(outcome==='not_found')fail(`no token with ident '${ident}'`);
        print(outcome==='revoked'?`Revoked token '${ident}'.`:`Token '${ident}' was already revoked.`);
      });return;
    }
    fail(`unknown 'token' subcommand '${sub}'`);
  }
  if(group==='admin') {
    const [sub,subject]=rest;if(!sub)fail('usage: status-admin admin <grant|revoke|list>');
    if(sub==='grant'||sub==='revoke') {
      if(subject===undefined)fail(`usage: status-admin admin ${sub} <subject>`);
      await with_db(true,async db=>{
        if(sub==='grant'){const created=await context('grant admin',()=>admins.grant_admin(db,subject));print(created?`Granted admin to '${subject}' (new identity created — takes effect on next login).`:`Granted admin to '${subject}'.`);}
        else{await context('revoke admin',()=>admins.set_admin(db,subject,false));print(`Revoked admin from '${subject}' (any live session is killed immediately).`);}
      });return;
    }
    if(sub==='list') {
      await with_db(true,async db=>{
        const users=await context('list admins',()=>admins.list(db));if(!users.length){print('(no admin identities)');return;}
        print(`${'ADMIN'.padEnd(6)}  ${'SUBJECT'.padEnd(28)}  EMAIL`);
        for(const u of users)print(`${(u.is_admin?'yes':'no').padEnd(6)}  ${truncate(u.user_id,28).padEnd(28)}  ${u.email??''}`);
      });return;
    }
    fail(`unknown 'admin' subcommand '${sub}'`);
  }
  if(group==='import-kener-history') {
    let file:string|undefined,page:string|undefined,until:string|undefined,dry_run=false,actor='status-admin:import-kener-history';
    const mapping=new Map<string,string>();
    for(let i=0;i<rest.length;i++) {
      const flag=rest[i],value=()=>{const raw=rest[++i];return raw===undefined||raw.startsWith('--')?fail(`${flag} needs a value`):raw;};
      switch(flag) {
        case '--file':file=value();break;
        case '--page':page=value();break;
        case '--until':until=history_import.timestamp(value(),0,true);break;
        case '--map':maintenance_import.add_mapping(value(),0,mapping);break;
        case '--map-file':maintenance_import.parse_mapping(await readFile(value(),'utf8'),mapping);break;
        case '--dry-run':dry_run=true;break;
        case '--actor':actor=value();break;
        default:fail(`unknown flag for 'import-kener-history': ${flag}`);
      }
    }
    if(file===undefined)fail('--file is required');if(page===undefined)fail('--page is required');
    await with_db(false,async db=>{
      const result=await history_import.import_history(db,{file:file!,page:page!,mapping,until,dry_run,actor,migrate:true});
      io.out(history_import.render_report(result));
    });return;
  }
  if(group==='import-kener-maintenance') {
    let file:string|undefined,page:string|undefined,dry_run=false,as_of:Date|undefined,actor='status-admin:import-kener-maintenance';
    const mapping=new Map<string,string>();
    for(let i=0;i<rest.length;i++) {
      const flag=rest[i],value=(needs:string)=>rest[++i]??fail(`${flag} needs ${needs}`);
      switch(flag) {
        case '--file':file=value('a path');break;
        case '--page':page=value('a slug');break;
        case '--map':maintenance_import.add_mapping(value('tag=component'),0,mapping);break;
        case '--map-file':{const path=value('a path');maintenance_import.parse_mapping(await context(`read mapping file ${path}`,()=>readFile(path,'utf8')),mapping);break;}
        case '--dry-run':dry_run=true;break;
        case '--as-of':{const raw=value('an RFC3339 instant');try{as_of=parse_rfc3339(raw);}catch{fail(`--as-of '${raw}' is not RFC3339`);}break;}
        case '--actor':actor=value('a value');break;
        default:fail(`unknown flag for 'import-kener-maintenance': ${flag}`);
      }
    }
    if(file===undefined)fail('--file is required');if(page===undefined)fail('--page is required');
    if(as_of!==undefined&&!dry_run)fail('--as-of is only accepted with --dry-run');
    const raw=await context(`read ${file}`,()=>readFile(file!,'utf8'));
    const exported=await context(`${file} is not a Kener maintenance export`,()=>maintenance_import.parse_export(raw));
    await with_db(true,async db=>{
      const now=as_of??new Date();
      const plan=dry_run?await maintenance_import.dry_run(db,exported,page!,mapping,now):await maintenance_import.apply(db,exported,page!,mapping,now,actor);
      io.out(plan.render(dry_run));if(dry_run&&plan.unmapped.length)fail(`apply would refuse: unmapped monitor tags: ${plan.unmapped.join(', ')}`);
    });return;
  }
  if(group==='import-monitors') {
    const [file,...flags]=rest;if(file===undefined)fail('usage: import-monitors <inventory.json> [--page-slug SLUG] [--page-name NAME]');
    let slug='default',name='Status';
    for(let i=0;i<flags.length;i++) {
      const flag=flags[i];if(flag==='--page-slug')slug=flags[++i]??fail('--page-slug needs a value');else if(flag==='--page-name')name=flags[++i]??fail('--page-name needs a value');else fail(`unknown argument: ${flag}`);
    }
    const raw=await context(`read inventory ${file}`,()=>readFile(file,'utf8'));
    const monitors=await context('parse normalized Kener inventory JSON',()=>parse_monitors(raw));
    await with_db(true,async db=>{
      const {rows:[page]}=await context('upsert page',()=>db.query('INSERT INTO pages (slug,name) VALUES ($1,$2) ON CONFLICT (slug) DO UPDATE SET name=EXCLUDED.name RETURNING id',[slug,name]));
      const r=await context('import monitors',()=>import_monitors(db,page.id,monitors));
      print(`imported into page '${slug}' (${page.id}): ${r.components_created} components created, ${r.components_updated} updated, ${r.sources_set} sources set, ${r.groups_skipped} group-rollups skipped, ${r.skipped_unsupported} unsupported skipped, ${r.eval_unsupported} flagged for manual eval verification`);
      if(r.eval_unsupported>0)print(`note: ${r.eval_unsupported} monitor(s) used a Kener body/indicator eval that a status-only probe can't reproduce; their components carry a "verify manually" note and should be reviewed before trusting them for parity.`);
    });return;
  }
  fail(`unknown command group '${group}'\n\n${USAGE}`);
}
export async function main(args=process.argv.slice(2),io:IO=stdio):Promise<void> {
  try{await run(args,io);}catch(error){io.err(`error: ${error_message(error)}\n`);process.exitCode=1;}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await main();
