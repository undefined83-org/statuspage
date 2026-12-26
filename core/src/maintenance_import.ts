import {parse_json,rust_trim,object,text_field,int_field,array_field,I64_MIN,I64_MAX,serde_datetime,type Int64} from './json.ts';
import {one,tx,type Queryable} from './db.ts';
import {record} from './audit.ts';
import {notify_page_event} from './page_events.ts';
import {Rrule,RruleError,Series} from './maintenance.ts';
export const IMPORT_SOURCE='kener';
export const SCHEMA_VERSION=1;
export interface Export {schema_version:number;observed_at?:string|null;source_version?:string|null;maintenances:KenerMaintenance[];events:KenerEvent[];monitors?:unknown[]}
export interface KenerMaintenance {id:Int64;title:string;description?:string|null;start_date_time:number;duration_seconds:number;rrule:string;status:string;is_global?:string|null;monitors?:KenerMaintenanceMonitor[]}
export interface KenerMaintenanceMonitor {monitor_tag:string;name?:string|null;monitor_impact?:string|null}
export interface KenerEvent {id:Int64;maintenance_id:Int64;start_date_time:number;end_date_time:number;status:string}
export class ImportError extends Error {
  readonly code:string;
  constructor(code:string,message:string,cause?:unknown){super(message,{cause});this.name='ImportError';this.code=code;}
}
export function add_mapping(pair:string,line:number,into:Map<string,string>):void {
  const split=pair.indexOf('='),tag=rust_trim(pair.slice(0,split)),key=rust_trim(pair.slice(split+1));
  if(split<0||!tag||!key)throw new ImportError('MappingSyntax',`mapping line ${line}: '${pair}' is not tag=component`);
  const duplicate=into.has(tag);into.set(tag,key);
  if(duplicate)throw new ImportError('MappingDuplicate',`monitor tag '${tag}' is mapped twice`);
}
export function parse_mapping(text:string,into=new Map<string,string>()):Map<string,string> {
  text.split(/\r?\n/).forEach((raw,n)=>{const line=rust_trim(raw.split('#')[0]);if(line)add_mapping(line,n+1,into);});return into;
}
export interface ComponentRef {id:string;name:string}
export interface MonitorPlan {tag:string;impact:string|null;component:ComponentRef|null}
export const Action={Create:'create',Exists:'exists'} as const;
export type Action=typeof Action[keyof typeof Action];
export interface OccurrencePlan {kener_id:Int64;start:Date;end:Date;source_status:string;action:Action}
export interface SeriesPlan {kener_id:Int64;action:Action;existing_id:string|null;title:string;body:string|null;rrule:string;describe:string;start:Date;end:Date;monitors:MonitorPlan[];history:OccurrencePlan[];future:number;source:unknown}
export interface Totals {series_create:number;series_exist:number;history_record:number;history_exist:number;history_never_closed:number;future:number}
export interface PlanData {page_id:string;page_slug:string;now:Date;schema_version:number;source_version:string|null;observed_at:string|null;events_in_export:number;series:SeriesPlan[];unmapped:string[];unused_mappings:string[]}
const rfc=(date:Date)=>date.toISOString().replace(/\.000Z$/,'Z');
export class Plan implements PlanData {
  page_id!:string;page_slug!:string;now!:Date;schema_version!:number;source_version!:string|null;observed_at!:string|null;events_in_export!:number;series!:SeriesPlan[];unmapped!:string[];unused_mappings!:string[];
  constructor(data:PlanData){Object.assign(this,data);}
  totals():Totals {
    const t:Totals={series_create:0,series_exist:0,history_record:0,history_exist:0,history_never_closed:0,future:0};
    for(const s of this.series) {
      if(s.action===Action.Create)t.series_create++;else t.series_exist++;
      for(const o of s.history)if(o.action===Action.Create){t.history_record++;if(o.source_status!=='COMPLETED')t.history_never_closed++;}else t.history_exist++;
      t.future+=s.future;
    }
    return t;
  }
  is_noop():boolean {const t=this.totals();return t.series_create===0&&t.history_record===0;}
  render(dry_run:boolean):string {
    const t=this.totals();
    let out=dry_run?'import-kener-maintenance: DRY RUN — nothing written\n':'import-kener-maintenance: applied\n';
    out+=`export   schema ${this.schema_version} · Kener ${this.source_version??'?'} · observed ${this.observed_at??'?'} · ${this.series.length} maintenances · ${this.events_in_export} events\n`;
    out+=`page     ${this.page_slug} (${this.page_id})\nas of    ${rfc(this.now)} — events started by then are history; later ones come from the rule\n\nseries\n`;
    for(const s of this.series) {
      out+=`  ${s.action.padEnd(6)}  kener#${String(s.kener_id).padEnd(4)} ${s.title.padEnd(34)} ${s.rrule.padEnd(24)} ${s.describe}\n`;
      out+=`          components: ${s.monitors.map(m=>`${m.tag} -> ${m.component?`${m.component.name} (${m.component.id})`:'UNMAPPED'} [${m.impact??'-'}]`).join(', ')}\n`;
      const record=s.history.filter(o=>o.action===Action.Create).length,never_closed=s.history.filter(o=>o.action===Action.Create&&o.source_status!=='COMPLETED').length;
      out+=`          history: record ${record} (COMPLETED ${record-never_closed}, SCHEDULED never closed ${never_closed}), already recorded ${s.history.length-record}; future ${s.future} (from the rule, not stored)\n`;
    }
    out+=`\nunmapped monitor tags: ${this.unmapped.length?this.unmapped.join(', '):'none'}\nunused mappings: ${this.unused_mappings.length?this.unused_mappings.join(', '):'none'}\n\ntotals\n`;
    out+=`  series   create ${t.series_create}  exist ${t.series_exist}\n  history  record ${t.history_record}  exist ${t.history_exist}  (of the recorded: COMPLETED ${t.history_record-t.history_never_closed}, SCHEDULED never closed ${t.history_never_closed})\n`;
    out+=`  future   ${t.future} (from the rule)\n  events   ${this.events_in_export} = ${t.history_record} + ${t.history_exist} + ${t.future}\n`;
    if(this.unmapped.length)out+='\nAPPLY WOULD REFUSE: map every monitor tag above first.\n';
    return out;
  }
}
function from_unix(id:Int64,what:string,secs:number):Date {
  const date=new Date(secs*1000);
  // time::OffsetDateTime's default range is year -9999 through 9999.
  if(!Number.isInteger(secs)||!Number.isFinite(+date)||date.getUTCFullYear() < -9999 || date.getUTCFullYear()>9999)
    throw new ImportError('Event',`Kener event ${id}: ${what} ${secs} is not a unix timestamp`);
  return date;
}
const uuid=(key:string)=>/^(?:urn:uuid:)?(?:\{[0-9a-f-]{36}\}|[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(key);
export async function resolve_component(db:Queryable,page_id:string,tag:string,key:string):Promise<ComponentRef> {
  const error=(reason:string)=>new ImportError('ComponentKey',`--map ${tag}=${key}: ${reason}`);
  if(uuid(key)) {
    const normalized=key.replace(/^urn:uuid:/i,'').replace(/[{}]/g,'');
    const row=(await db.query<ComponentRef>('SELECT id,name FROM components WHERE id=$1 AND page_id=$2',[normalized,page_id])).rows[0];
    if(!row)throw error('no such component on this page');return row;
  }
  let found=(await db.query<ComponentRef>(`SELECT DISTINCT c.id,c.name FROM components c
    JOIN status_sources s ON s.component_id=c.id AND s.page_id=c.page_id
    WHERE c.page_id=$1 AND s.config->>'_kener_tag'=$2`,[page_id,key])).rows;
  if(!found.length)found=(await db.query<ComponentRef>('SELECT id,name FROM components WHERE page_id=$1 AND name=$2',[page_id,key])).rows;
  if(found.length===1)return found[0];
  if(!found.length)throw error('no component on this page has that id, imported Kener tag or name');
  throw error(`ambiguous: ${found.length} components match; use the component id`);
}
export async function plan(db:Queryable,exported:Export,page_slug:string,mapping:Map<string,string>,now:Date):Promise<Plan> {
  if(exported.schema_version!==SCHEMA_VERSION)throw new ImportError('Schema',`export schema_version ${exported.schema_version} is not supported (expected ${SCHEMA_VERSION})`);
  const page=(await db.query('SELECT id FROM pages WHERE slug=$1',[page_slug])).rows[0];
  if(!page)throw new ImportError('PageNotFound',`page '${page_slug}' not found`);
  const page_id:string=page.id,definitions=new Map<string,{m:KenerMaintenance;series:Series}>();
  for(const m of exported.maintenances) {
    const bad=(reason:string)=>new ImportError('Definition',`Kener maintenance ${m.id}: ${reason}`);
    if(definitions.has(String(m.id)))throw bad('appears twice');
    if(m.status!=='ACTIVE')throw bad(`status '${m.status}' is not supported (only ACTIVE)`);
    if(!rust_trim(m.title))throw bad('title is empty');
    if(m.duration_seconds<=0)throw bad('duration_seconds must be positive');
    const start=from_unix(m.id,'start_date_time',m.start_date_time);
    try { definitions.set(String(m.id),{m,series:new Series(Rrule.parse(m.rrule),start,new Date(+start+m.duration_seconds*1000))}); }
    catch(error) {
      if(!(error instanceof RruleError))throw error;
      throw new ImportError('Rule',`Kener maintenance ${m.id}: rrule '${m.rrule}' refused: ${error.code}: ${error.message}`,error);
    }
  }
  const history=new Map<string,OccurrencePlan[]>(),future=new Map<string,number>(),seen_ids=new Set<string>(),seen_starts=new Set<string>();
  for(const e of exported.events) {
    const bad=(reason:string)=>new ImportError('Event',`Kener event ${e.id}: ${reason}`);
    if(seen_ids.has(String(e.id)))throw bad('appears twice');seen_ids.add(String(e.id));
    const def=definitions.get(String(e.maintenance_id));
    if(!def)throw bad(`belongs to maintenance ${e.maintenance_id}, which is not in the export`);
    const start=from_unix(e.id,'start_date_time',e.start_date_time),end=from_unix(e.id,'end_date_time',e.end_date_time);
    if(end<=start)throw bad('ends before it starts');
    const key=`${e.maintenance_id}:${e.start_date_time}`;
    if(seen_starts.has(key))throw bad(`a second event of maintenance ${e.maintenance_id} starts at the same time`);seen_starts.add(key);
    if((e.status==='COMPLETED'||e.status==='SCHEDULED')&&start<=now) {
      if(!history.has(String(e.maintenance_id)))history.set(String(e.maintenance_id),[]);
      history.get(String(e.maintenance_id))!.push({kener_id:e.id,start,end,source_status:e.status,action:Action.Create});
    } else if(e.status==='SCHEDULED') {
      if(!def.series.occurrences(start,end).some(o=>+o.start===+start && +o.end===+end))throw bad(`is in the future but is not an occurrence of maintenance ${e.maintenance_id}'s rule (${def.series.describe()}); importing would lose it`);
      future.set(String(e.maintenance_id),(future.get(String(e.maintenance_id))??0)+1);
    } else if(e.status==='COMPLETED')throw bad('is COMPLETED but has not started yet');
    else throw bad(`status '${e.status}' is not supported (COMPLETED or SCHEDULED)`);
  }
  const existing_series=new Map<string,string>((await db.query('SELECT import_id,id FROM maintenances WHERE page_id=$1 AND import_source=$2',[page_id,IMPORT_SOURCE])).rows.map(r=>[r.import_id,r.id]));
  const existing_occurrences=new Set<string>((await db.query('SELECT import_id FROM maintenance_occurrences WHERE page_id=$1 AND import_source=$2',[page_id,IMPORT_SOURCE])).rows.map(r=>r.import_id));
  const used=[...new Set([...definitions.values()].flatMap(({m})=>(m.monitors??[]).map(x=>x.monitor_tag)))].sort();
  const resolved=new Map<string,ComponentRef>(),unmapped:string[]=[];
  for(const tag of used) {const key=mapping.get(tag);if(key!==undefined)resolved.set(tag,await resolve_component(db,page_id,tag,key));else unmapped.push(tag);}
  const unused_mappings=[...mapping.keys()].filter(k=>!used.includes(k)).sort();
  const series_plans:SeriesPlan[]=[];
  for(const [id,{m,series}] of [...definitions.entries()].sort(([a],[b])=>BigInt(a)<BigInt(b)?-1:BigInt(a)>BigInt(b)?1:0)) {
    const existing_id=existing_series.get(String(id))??null,events=history.get(id)??[];
    events.sort((a,b)=>+a.start-+b.start);
    for(const o of events)if(existing_occurrences.has(String(o.kener_id)))o.action=Action.Exists;
    const source={id:m.id,title:m.title,description:m.description??null,start_date_time:m.start_date_time,duration_seconds:m.duration_seconds,rrule:m.rrule,status:m.status,is_global:m.is_global??null,monitors:(m.monitors??[]).map(x=>({monitor_tag:x.monitor_tag,name:x.name??null,monitor_impact:x.monitor_impact??null}))};
    series_plans.push({kener_id:m.id,action:existing_id?Action.Exists:Action.Create,existing_id,title:rust_trim(m.title),body:m.description!==undefined&&m.description!==null&&rust_trim(m.description)!==''?m.description:null,rrule:series.rule.canonical(),describe:series.describe(),start:series.start,end:new Date(+series.start+series.duration),
      monitors:(m.monitors??[]).map(x=>({tag:x.monitor_tag,impact:x.monitor_impact??null,component:resolved.get(x.monitor_tag)??null})),history:events,future:future.get(id)??0,source});
  }
  return new Plan({page_id,page_slug,now,schema_version:exported.schema_version,source_version:exported.source_version??null,observed_at:exported.observed_at??null,events_in_export:exported.events.length,series:series_plans,unmapped,unused_mappings});
}
export async function dry_run(db:Queryable,exported:Export,page_slug:string,mapping:Map<string,string>,now:Date):Promise<Plan> {return plan(db,exported,page_slug,mapping,now);}
export async function apply(db:Queryable,exported:Export,page_slug:string,mapping:Map<string,string>,now:Date,actor:string):Promise<Plan> {
  return tx(db,async client=>{
    await client.query('SELECT pg_advisory_xact_lock(20025, hashtext($1))',[page_slug]);
    const result=await plan(client,exported,page_slug,mapping,now);
    if(result.unmapped.length)throw new ImportError('Unmapped',`unmapped monitor tags (add --map tag=component for each): ${result.unmapped.join(', ')}`);
    const planned=result.totals();let wrote_series=0,wrote_history=0;
    for(const s of result.series) {
      const component_ids=[...new Set(s.monitors.flatMap(m=>m.component?[m.component.id]:[]))].sort();
      let maintenance_id=s.existing_id;
      if(s.action!==Action.Exists||!maintenance_id) {
        maintenance_id=(await one<{id:string}>(client,`INSERT INTO maintenances
          (page_id,title,body,status,scheduled_start,scheduled_end,rrule,import_source,import_id)
          VALUES ($1,$2,$3,'scheduled',$4,$5,$6,$7,$8) RETURNING id`,[result.page_id,s.title,s.body,s.start,s.end,s.rrule,IMPORT_SOURCE,String(s.kener_id)])).id;
        await client.query('INSERT INTO maintenance_components (maintenance_id,component_id,page_id) SELECT $1,unnest($3::uuid[]),$2',[maintenance_id,result.page_id,component_ids]);
        await record(client,result.page_id,actor,'import','maintenance',maintenance_id,null,{title:s.title,body:s.body,status:'scheduled',rrule:s.rrule,scheduled_start:serde_datetime(s.start),scheduled_end:serde_datetime(s.end),component_ids,import_source:IMPORT_SOURCE,import_id:String(s.kener_id),source:s.source});
        wrote_series++;
      }
      const added=s.history.filter(o=>o.action===Action.Create);if(!added.length)continue;
      const starts=added.map(o=>o.start),ends=added.map(o=>o.end),statuses=added.map(o=>o.source_status),ids=added.map(o=>String(o.kener_id));
      const inserted=(await client.query(`INSERT INTO maintenance_occurrences
        (maintenance_id,page_id,starts_at,ends_at,source_status,import_source,import_id)
        SELECT $1,$2,s,e,st,$7,i FROM unnest($3::timestamptz[],$4::timestamptz[],$5::text[],$6::text[]) AS x(s,e,st,i)
        ON CONFLICT DO NOTHING`,[maintenance_id,result.page_id,starts,ends,statuses,ids,IMPORT_SOURCE])).rowCount??0;
      wrote_history+=inserted;
      await record(client,result.page_id,actor,'import_occurrences','maintenance',maintenance_id,null,{count:inserted,first_start:serde_datetime(starts[0]),last_end:serde_datetime(ends.at(-1)!),import_source:IMPORT_SOURCE,import_ids:ids,never_closed_import_ids:added.filter(o=>o.source_status!=='COMPLETED').map(o=>String(o.kener_id))});
    }
    if(wrote_series!==planned.series_create)throw new ImportError('Drift',`apply wrote ${wrote_series} series, the plan said ${planned.series_create}; rolled back`);
    if(wrote_history!==planned.history_record)throw new ImportError('Drift',`apply wrote ${wrote_history} occurrences, the plan said ${planned.history_record}; rolled back`);
    if(!result.is_noop()) await notify_page_event(client,{
      page_id:result.page_id,kind:'maintenance',id:result.page_id,slug:result.page_slug,op:'import'
    });
    return result;
  });
}
// The CLI's Serde-equivalent shape validation; unknown export fields are ignored.
export function parse_export(raw:string):Export {
  const e=object(parse_json(raw));
  const maintenance=(value:unknown):KenerMaintenance=>{
    const m=object(value);
    return {id:int_field(m,'id',I64_MIN,I64_MAX)!,title:text_field(m,'title')!,description:text_field(m,'description',true),
      start_date_time:Number(int_field(m,'start_date_time',I64_MIN,I64_MAX)!),duration_seconds:Number(int_field(m,'duration_seconds',I64_MIN,I64_MAX)!),
      rrule:text_field(m,'rrule')!,status:text_field(m,'status')!,is_global:text_field(m,'is_global',true),
      monitors:array_field(m,'monitors',true).map(v=>{const o=object(v);return {monitor_tag:text_field(o,'monitor_tag')!,name:text_field(o,'name',true),monitor_impact:text_field(o,'monitor_impact',true)};})};
  };
  const event=(value:unknown):KenerEvent=>{
    const o=object(value);return {id:int_field(o,'id',I64_MIN,I64_MAX)!,maintenance_id:int_field(o,'maintenance_id',I64_MIN,I64_MAX)!,start_date_time:Number(int_field(o,'start_date_time',I64_MIN,I64_MAX)!),end_date_time:Number(int_field(o,'end_date_time',I64_MIN,I64_MAX)!),status:text_field(o,'status')!};
  };
  return {schema_version:Number(int_field(e,'schema_version',0n,0xffffffffn)!),observed_at:text_field(e,'observed_at',true),source_version:text_field(e,'source_version',true),maintenances:array_field(e,'maintenances').map(maintenance),events:array_field(e,'events').map(event),monitors:array_field(e,'monitors',true)};
}
