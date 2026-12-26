import { upsert_component_group } from './component_groups.ts';
import {parse_json,assert_field,object,text_field,int_field} from './json.ts';
import {one,tx,type Queryable} from './db.ts';
import {parse_http_assertion} from './http_assertion.ts';
export interface Monitor {
  tag:string;name:string;type:string;category?:string|null;check:string;target?:string|null;method?:string|null;
  interval_s?:number|null;timeout_ms?:number|null;expect?:string|null;expect_status?:number|null;assertion?:unknown;
  expect_values?:string[]|null;record?:string|null;nameserver?:string|null;
}
export interface ImportReport {components_created:number;components_updated:number;sources_set:number;groups_skipped:number;skipped_unsupported:number;eval_unsupported:number}
export interface MappedSource {kind:'http'|'tcp'|'tls'|'dns';config:Record<string,unknown>;eval_faithful:boolean}
const IMPORT_TAG='kener-import';
const UNSUPPORTED_EVAL_NOTE='import: unsupported eval — verify manually';
export function source_for(m:Monitor):MappedSource|null {
  if(m.target===null||m.target===undefined)return null;
  if(m.check==='http') {
    const url=m.target,config:Record<string,unknown>={url};
    if(m.method!==null&&m.method!==undefined)config.method=m.method;
    if(m.expect_status!==null&&m.expect_status!==undefined)config.expect_status=m.expect_status;
    let assertion_valid=false;
    if(m.assertion!==null&&m.assertion!==undefined && Number.isInteger(m.expect_status) && m.expect_status!>=100 && m.expect_status!<=599) {
      try { parse_http_assertion(m.assertion); assertion_valid=true;config.assertion=m.assertion; } catch { /* malformed eval remains flagged */ }
    }
    let eval_faithful:boolean;
    if(m.assertion!==null&&m.assertion!==undefined)eval_faithful=assertion_valid;
    else if(m.expect==='custom-eval') {
      eval_faithful=url.includes(':5005/v2/')||url.endsWith('/v2/');
      if(eval_faithful)config.expect_status_in=[401];
    } else eval_faithful=m.expect===null||m.expect===undefined||['UP if 2xx-3xx/429','UP if 2xx-3xx'].includes(m.expect);
    return {kind:'http',config,eval_faithful};
  }
  if(m.check==='tcp'||m.check==='tls-cert') {
    const split=m.target.lastIndexOf(':');if(split<=0)return null;
    const raw=m.target.slice(split+1);if(/^\+?\d+$/.exec(raw)?.[0]!==raw||Number(raw)>65535)return null;
    return {kind:m.check==='tcp'?'tcp':'tls',config:{host:m.target.slice(0,split),port:Number(raw)},eval_faithful:true};
  }
  if(m.check==='dns') {
    const config:Record<string,unknown>={host:m.target};
    if(m.expect_values!==null&&m.expect_values!==undefined)config.expect=m.expect_values;
    if(m.record!==null&&m.record!==undefined)config.record=m.record;
    if(m.nameserver!==null&&m.nameserver!==undefined)config.nameserver=m.nameserver;
    return {kind:'dns',config,eval_faithful:true};
  }
  return null;
}
// Like Rust, each monitor commits independently, and operator descriptions survive reimports.
export async function import_monitors(db:Queryable,page_id:string,monitors:Monitor[]):Promise<ImportReport> {
  const report:ImportReport={components_created:0,components_updated:0,sources_set:0,groups_skipped:0,skipped_unsupported:0,eval_unsupported:0};
  for(const m of monitors) {
    if(m.type==='group'||m.check==='group-rollup'){report.groups_skipped++;continue;}
    const mapped=source_for(m);if(!mapped){report.skipped_unsupported++;continue;}
    const description=mapped.eval_faithful?null:UNSUPPORTED_EVAL_NOTE;
    if(!mapped.eval_faithful)report.eval_unsupported++;
    await tx(db,async client=>{
      let group_id:string|null=null;
      if(m.category!==null&&m.category!==undefined) {
        group_id=(await client.query('SELECT id FROM component_groups WHERE page_id=$1 AND name=$2',[page_id,m.category])).rows[0]?.id??null;
        if(!group_id)group_id=await upsert_component_group(client,page_id,m.category);
      }
      const existing=(await client.query(`SELECT id, component_id, count(*) OVER (PARTITION BY component_id) = 1 AS unique_match
        FROM status_sources WHERE page_id=$1
        AND config ->> '_import_tag'=$2 AND config ->> '_kener_tag'=$3 LIMIT 1`,[page_id,IMPORT_TAG,m.tag])).rows[0];
      let component_id:string;
      if(existing) {
        component_id=existing.component_id;
        await client.query(`UPDATE components SET name=$2,group_id=$3,
          description=CASE WHEN $4::text IS NOT NULL AND description IS NULL THEN $4 ELSE description END,
          updated_at=now() WHERE id=$1`,[component_id,m.name,group_id,description]);
        report.components_updated++;
      } else {
        component_id=(await one<{id:string}>(client,'INSERT INTO components (page_id,group_id,name,description) VALUES ($1,$2,$3,$4) RETURNING id',[page_id,group_id,m.name,description])).id;
        report.components_created++;
      }
      const config={...mapped.config,_import_tag:IMPORT_TAG,_kener_tag:m.tag};
      // Legacy tags are not unique. Keep the old component-scoped choice when
      // more than one source on the chosen component matches.
      let source = existing;
      if (existing && !existing.unique_match) {
        source = (await client.query(`SELECT id FROM status_sources WHERE component_id=$1
          AND config ->> '_import_tag'=$2 AND config ->> '_kener_tag'=$3 LIMIT 1`, [component_id, IMPORT_TAG, m.tag])).rows[0];
      }
      if(source) await client.query(`UPDATE status_sources SET kind=$2,config=$3,
        interval_seconds=coalesce($4,interval_seconds),timeout_ms=coalesce($5,timeout_ms) WHERE id=$1`,
        [source.id,mapped.kind,JSON.stringify(config),m.interval_s??null,m.timeout_ms??null]);
      else await client.query(`INSERT INTO status_sources (component_id,page_id,kind,config,interval_seconds,timeout_ms)
        VALUES ($1,$2,$3,$4,coalesce($5,60),coalesce($6,5000))`,[component_id,page_id,mapped.kind,JSON.stringify(config),m.interval_s??null,m.timeout_ms??null]);
      report.sources_set++;
    });
  }
  return report;
}
export function parse_monitors(raw:string):Monitor[] {
  const value=parse_json(raw);if(!Array.isArray(value))throw Error('invalid type: expected a sequence');
  return value.map(item=>{
    const o=object(item),string=(key:string)=>text_field(o,key,true),integer=(key:string,min:bigint,max:bigint)=>{const n=int_field(o,key,min,max,true);return n===null?null:Number(n);};
    assert_field(o,'assertion');assert_field(o,'expect_values');
    const vals=o.expect_values;
    if(vals!==undefined&&vals!==null&&(!Array.isArray(vals)||!vals.every(v=>typeof v==='string')))throw Error('expect_values must be a sequence of strings');
    return {tag:text_field(o,'tag')!,name:text_field(o,'name')!,type:text_field(o,'type')!,category:string('category'),check:text_field(o,'check')!,target:string('target'),method:string('method'),interval_s:integer('interval_s',-2147483648n,2147483647n),timeout_ms:integer('timeout_ms',-2147483648n,2147483647n),expect:string('expect'),expect_status:integer('expect_status',0n,65535n),assertion:o.assertion??null,expect_values:vals as string[]|null|undefined,record:string('record'),nameserver:string('nameserver')};
  });
}
