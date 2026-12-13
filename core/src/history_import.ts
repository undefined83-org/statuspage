import {createReadStream} from 'node:fs';
import {createGunzip} from 'node:zlib';
import {appendFile,mkdtemp,readdir,rm} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {createHash,randomUUID} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {record} from './audit.ts';
import {run_migrations} from './migrate.ts';
import {tx,withClient,type Queryable} from './db.ts';
import {resolve_component} from './maintenance_import.ts';

export const BATCH_SIZE=10_000;
const MARKER='kener-history';
const statuses:Record<string,string>={UP:'operational',DOWN:'major_outage',DEGRADED:'degraded',MAINTENANCE:'maintenance'};
export class HistoryImportError extends Error {
  readonly code:string;
  readonly line:number;
  constructor(code:string,line:number,message:string) {
    super(`${code}${line?` at line ${line}`:''}: ${message}`);this.name='HistoryImportError';this.code=code;this.line=line;
  }
}
const bad=(code:string,line:number,message:string):never=>{throw new HistoryImportError(code,line,message);};
export interface ValidationIssue {code:string;line:number;message:string}
interface Row {tag:string;at:string;status:string;latency:number|null;type:string|null}
interface Source {id:string;component_id:string;name:string;tag:string;interval_seconds:number}
export interface ComponentReport {component_id:string;name:string;imported:number;first:string;last:string}
export interface HistoryReport {
  dry_run:boolean;valid:boolean;rows_read:number;imported:number;duplicates_skipped:number;overlap_skipped:number;
  no_data_skipped:number;unmapped:Record<string,number>;invalid:number;validation_errors:ValidationIssue[];
  cadence_seconds:Record<string,number|null>;components:ComponentReport[];mapping:Array<{tag:string;source_id:string;component_id:string;name:string}>;
}
export interface Options {file:string;page:string;mapping?:Map<string,string>;dry_run?:boolean;until?:string;actor?:string;/** CLI only: migrate after successful validation, never in dry run. */ migrate?:boolean}

// Numeric epochs use seconds/ms; RFC3339 retains PostgreSQL's microsecond
// precision, so two observations in the same millisecond cannot silently merge.
export function timestamp(value:unknown,line=0,rfc_only=false):string {
  if(!rfc_only&&(typeof value==='number'||typeof value==='string'&&/^[+-]?\d+$/.test(value))) {
    const n=Number(value),ms=Math.abs(n)<100_000_000_000?n*1000:n,date=new Date(ms);
    if(Number.isSafeInteger(n)&&Number.isFinite(+date)&&date.getUTCFullYear()>=1&&date.getUTCFullYear()<=9999)return date.toISOString().slice(0,-1)+'000Z';
  }
  if(typeof value==='string') {
    const m=/^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?([Zz]|[+-]\d{2}:\d{2})$/.exec(value);
    if(m) {
      const [,y,mo,d,h,mi,s,f='',zone]=m,offset=zone==='Z'||zone==='z'?'00:00':zone.slice(1);
      const day=new Date(`${y}-${mo}-${d}T00:00:00Z`),date=new Date(value);
      if(Number(y)>=1&&Number(mo)>=1&&Number(mo)<=12&&Number(d)>=1&&day.getUTCDate()===Number(d)&&
        Number(h)<=23&&Number(mi)<=59&&Number(s)<=59&&Number(offset.slice(0,2))<=23&&Number(offset.slice(3))<=59&&
        Number.isFinite(+date)&&date.getUTCFullYear()>=1&&date.getUTCFullYear()<=9999) {
        const fraction=f.padEnd(6,'0');
        return date.toISOString().slice(0,19)+'.'+fraction+'Z';
      }
    }
  }
  return bad('Timestamp',line,'expected integer unix seconds/ms or RFC3339 (at most six fractional digits)');
}
function normalize(value:unknown,line:number):Row {
  if(value===null||typeof value!=='object'||Array.isArray(value))return bad('Row',line,'expected an object');
  const o=value as Record<string,unknown>,tag=o.monitor_tag??o.tag;
  if(typeof tag!=='string'||!tag.trim())return bad('MonitorTag',line,'monitor_tag (or tag) must be nonempty');
  const at=timestamp(o.timestamp,line);
  if(typeof o.status!=='string')return bad('Status',line,'status must be UP, DOWN, DEGRADED, MAINTENANCE or NO_DATA');
  const status=o.status.trim().toUpperCase();
  if(status!=='NO_DATA'&&!Object.hasOwn(statuses,status))return bad('Status',line,'expected UP, DOWN, DEGRADED, MAINTENANCE or NO_DATA');
  const raw=o.latency,latency=raw===null||raw===undefined||raw===''?null:typeof raw==='number'?raw:typeof raw==='string'&&/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw)?Number(raw):NaN;
  if(latency!==null&&(!Number.isFinite(latency)||latency<0||latency>2147483647))return bad('Latency',line,'latency must be null or finite milliseconds in 0..2147483647');
  if(o.type!==null&&o.type!==undefined&&typeof o.type!=='string')return bad('Type',line,'type must be a string or null');
  return {tag,at,status:status==='NO_DATA'?status:statuses[status],latency:latency===null?null:Math.trunc(latency),type:typeof o.type==='string'?o.type:null};
}

// RFC4180 fields (including escaped quotes and multiline quoted fields). Only
// one logical record and one bounded batch are resident in memory.
export async function* export_rows(file:string):AsyncGenerator<{line:number;value?:unknown;error?:HistoryImportError}> {
  // A `.gz` export is decompressed while streaming, so a multi-million-row
  // capture never needs an uncompressed copy on disk.
  const raw_input=createReadStream(file),input=file.endsWith('.gz')?raw_input.pipe(createGunzip()):raw_input;
  input.setEncoding('utf8');
  const lines=createInterface({input,crlfDelay:Infinity});
  let format:'ndjson'|'csv'|undefined,header:string[]|undefined,n=0,start=0,fields:string[]=[],field='',quoted=false,closed=false;
  try {
    for await(let raw of lines) {
      n++;if(n===1)raw=raw.replace(/^\uFEFF/,'');
      if(!format) {if(!raw.trim())continue;format=raw.trimStart().startsWith('{')?'ndjson':'csv';}
      if(format==='ndjson') {
        if(!raw.trim())continue;
        try {yield {line:n,value:JSON.parse(raw)};}
        catch {yield {line:n,error:new HistoryImportError('JSON',n,'invalid JSON object')};}
        continue;
      }
      if(!start) {if(!raw.trim())continue;start=n;}
      let error=false;
      for(let i=0;i<raw.length;i++) {
        const ch=raw[i];
        if(quoted) {
          if(ch==='"') {if(raw[i+1]==='"'){field+='"';i++;}else{quoted=false;closed=true;}}
          else field+=ch;
        } else if(ch===',') {fields.push(field);field='';closed=false;}
        else if(ch==='"'&&!field&&!closed)quoted=true;
        else if(closed||ch==='"') {error=true;break;}
        else field+=ch;
      }
      if(error) {
        yield {line:start,error:new HistoryImportError('CSV',start,'malformed quoting')};
        fields=[];field='';quoted=false;closed=false;start=0;continue;
      }
      if(quoted){field+='\n';continue;}
      fields.push(field);
      if(!header) {
        header=fields;
        if(new Set(header).size!==header.length||!header.includes('timestamp')||!header.includes('status')||!header.includes('monitor_tag')&&!header.includes('tag')) {
          yield {line:start,error:new HistoryImportError('CSVHeader',start,'expected unique headers including monitor_tag (or tag), timestamp, status')};return;
        }
      } else if(fields.length!==header.length)yield {line:start,error:new HistoryImportError('CSV',start,'field count differs from header')};
      else yield {line:start,value:Object.fromEntries(header.map((key,i)=>[key,fields[i]]))};
      fields=[];field='';closed=false;start=0;
    }
    if(quoted)yield {line:start,error:new HistoryImportError('CSV',start,'unterminated quoted field')};
  } finally {lines.close();input.destroy();raw_input.destroy();}
}

// Feed UTC-day partitions in order. Only one day's timestamps and the gap
// histogram are retained; duplicates and export ordering cannot bias the mode.
export class CadenceHistogram {
  private previous:bigint|undefined;
  private gaps=new Map<bigint,number>();
  add_day(timestamps:string[]):void {
    timestamps.sort();
    for(const at of timestamps) {
      const micros=BigInt(Date.parse(at))*1000n+BigInt(at.slice(23,26));
      if(this.previous!==undefined&&micros>this.previous) {
        const gap=micros-this.previous;
        this.gaps.set(gap,(this.gaps.get(gap)??0)+1);
      }
      this.previous=micros;
    }
  }
  seconds():number|null {
    let mode:bigint|undefined,count=0;
    for(const [gap,n] of this.gaps)if(n>count||n===count&&(mode===undefined||gap<mode)){mode=gap;count=n;}
    // Detail stores integer seconds. Preserve microseconds while choosing the
    // mode, then round to the nearest second (positive subsecond gaps use 1s).
    return mode===undefined?null:Math.max(1,Number((mode+500_000n)/1_000_000n));
  }
}

async function sources(db:Queryable,page_id:string,tags:Iterable<string>,mapping:Map<string,string>):Promise<Map<string,Source>> {
  const rows=(await db.query(`SELECT s.id,s.component_id,s.interval_seconds,c.name,s.config->>'_kener_tag' AS tag,
    s.config->>'_import_tag' AS import_tag FROM status_sources s JOIN components c ON c.id=s.component_id
    WHERE s.page_id=$1`,[page_id])).rows;
  const result=new Map<string,Source>();
  for(const tag of tags) {
    const key=mapping.get(tag);
    let candidates=rows.filter(r=>r.import_tag==='kener-import'&&r.tag===tag);
    if(key!==undefined) {
      const component=await resolve_component(db,page_id,tag,key);
      const owned=rows.filter(r=>r.component_id===component.id),stable=candidates.filter(r=>r.component_id===component.id);
      candidates=stable.length?stable:owned;
    }
    if(candidates.length>1||key!==undefined&&!candidates.length)
      bad('SourceMapping',0,`tag '${tag}' needs exactly one existing source on the selected component; resolve ambiguous source configuration first`);
    if(candidates.length===1)result.set(tag,{...candidates[0],tag});
  }
  return result;
}

export async function import_history(db:Queryable,options:Options):Promise<HistoryReport> {
  const until=options.until===undefined?null:timestamp(options.until,0,true);
  const report:HistoryReport={dry_run:options.dry_run??false,valid:true,rows_read:0,imported:0,duplicates_skipped:0,overlap_skipped:0,
    no_data_skipped:0,unmapped:{},invalid:0,validation_errors:[],cadence_seconds:{},components:[],mapping:[]};
  const dir=await mkdtemp(path.join(os.tmpdir(),'kener-history-'));
  const tags=new Map<string,number>(),tag_files=new Map<string,string>();let buffered=0;
  const buffers=new Map<string,string[]>();
  const flush=async()=>{
    for(const [file,rows] of buffers)await appendFile(path.join(dir,file),rows.join(''),{mode:0o600});
    buffers.clear();buffered=0;
  };
  try {
    // No database mutation (not even migration/temporary DDL) before the entire
    // input has been validated. Private spool is also a snapshot of its bytes.
    for await(const item of export_rows(options.file)) {
      report.rows_read++;
      try {
        if(item.error)throw item.error;
        const row=normalize(item.value,item.line);
        if(row.status==='NO_DATA')report.no_data_skipped++;
        else tags.set(row.tag,(tags.get(row.tag)??0)+1);
        if(!tag_files.has(row.tag))tag_files.set(row.tag,createHash('sha256').update(row.tag).digest('hex'));
        const file=tag_files.get(row.tag)!+'.'+row.at.slice(0,10);
        if(!buffers.has(file))buffers.set(file,[]);
        buffers.get(file)!.push(JSON.stringify(row)+'\n');
        if(++buffered>=BATCH_SIZE)await flush();
      } catch(error) {
        if(!(error instanceof HistoryImportError))throw error;
        report.invalid++;report.valid=false;
        if(report.validation_errors.length<20)report.validation_errors.push({code:error.code,line:error.line,message:error.message});
      }
    }
    await flush();
    if(!report.valid&&!report.dry_run) {
      const e=report.validation_errors[0];throw new HistoryImportError(e.code,e.line,`validation failed (${report.invalid} invalid rows); nothing written`);
    }
    const files=(await readdir(dir)).sort();
    const histograms=new Map<string,CadenceHistogram>();
    for(const file of files) {
      const times:string[]=[];let tag:string|undefined;
      for await(const item of export_rows(path.join(dir,file))) {
        const row=item.value as Row;tag=row.tag;times.push(row.at);
      }
      if(tag!==undefined) {
        if(!histograms.has(tag))histograms.set(tag,new CadenceHistogram());
        histograms.get(tag)!.add_day(times);
      }
    }
    report.cadence_seconds=Object.fromEntries([...histograms].map(([tag,h])=>[tag,h.seconds()]));
    if(options.migrate&&!report.dry_run)await run_migrations(db);
    const page=(await db.query('SELECT id FROM pages WHERE slug=$1',[options.page])).rows[0];
    if(!page)bad('PageNotFound',0,`page '${options.page}' not found`);
    const resolved=await sources(db,page.id,tags.keys(),options.mapping??new Map());
    report.unmapped=Object.fromEntries([...tags].filter(([tag])=>!resolved.has(tag)));
    report.mapping=[...resolved.values()].map(s=>({tag:s.tag,source_id:s.id,component_id:s.component_id,name:s.name}));
    // One distinct timestamp cannot establish a cadence; use the mapped
    // source interval, just as live observations do. Unmapped tags retain null.
    for(const [tag,source] of resolved)if(report.cadence_seconds[tag]===null)report.cadence_seconds[tag]=source.interval_seconds;
    const components=new Map<string,ComponentReport>();
    await withClient(db,async client=>{
      // Serialize history imports for a page across chunk commits, including
      // dry runs; live probes keep running and their history is never changed.
      await client.query('SELECT pg_advisory_lock(20029,hashtext($1))',[page.id]);
      const seen='kener_seen_'+randomUUID().replaceAll('-','');
      try {
        if(report.dry_run)await client.query(`CREATE TEMP TABLE ${seen} (source_id uuid,observed_at timestamptz,PRIMARY KEY(source_id,observed_at))`);
        const apply_batch=async(batch:Row[],source:Source)=>{
          batch.sort((a,b)=>a.at.localeCompare(b.at));
          await tx(client,async conn=>{
            // Read the cutover again for every batch, rather than relying on an
            // old plan while a live prober may have added its first observation.
            const cutoff=(await conn.query(`SELECT min(observed_at)::text AS at FROM component_checks_history
              WHERE source_id=$1 AND detail->>'source' IS DISTINCT FROM 'kener-history'`,[source.id])).rows[0].at;
            const eligible:Row[]=[];
            // Compare timestamps in PostgreSQL, preserving microseconds and
            // using its timestamptz ordering for the explicit cutoff as well.
            const flags=(await conn.query(`SELECT ord, ($2::timestamptz IS NOT NULL AND at >= $2::timestamptz)
              OR ($3::timestamptz IS NOT NULL AND at >= $3::timestamptz) AS overlap
              FROM unnest($1::timestamptz[]) WITH ORDINALITY AS x(at,ord) ORDER BY ord`,[batch.map(r=>r.at),cutoff,until])).rows;
            let overlap=0;
            for(let i=0;i<batch.length;i++){if(flags[i].overlap)overlap++;else eligible.push(batch[i]);}
            let added:Array<{at:string}>=[];
            if(eligible.length) {
              if(report.dry_run) {
                added=(await conn.query(`WITH novel AS (
                  INSERT INTO ${seen} SELECT $1,at FROM unnest($2::timestamptz[]) AS x(at)
                  ON CONFLICT DO NOTHING RETURNING observed_at)
                  SELECT to_char(n.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at FROM novel n
                  WHERE NOT EXISTS (SELECT 1 FROM component_checks_history h WHERE h.source_id=$1
                    AND h.observed_at=n.observed_at AND h.detail->>'source'='kener-history')`,[source.id,eligible.map(r=>r.at)])).rows;
              } else {
                added=(await conn.query(`INSERT INTO component_checks_history
                  (source_id,component_id,page_id,observed_at,status,latency_ms,detail)
                  SELECT $1,$2,$3,at,status,latency,jsonb_build_object('source','kener-history','kener_type',kind,'interval_seconds',cadence)
                  FROM unnest($4::timestamptz[],$5::text[],$6::int[],$7::text[],$8::bigint[]) AS x(at,status,latency,kind,cadence)
                  ON CONFLICT (source_id,observed_at) WHERE detail->>'source'='kener-history' DO NOTHING
                  RETURNING to_char(observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`,
                  [source.id,source.component_id,page.id,eligible.map(r=>r.at),eligible.map(r=>r.status),eligible.map(r=>r.latency),eligible.map(r=>r.type),eligible.map(r=>report.cadence_seconds[r.tag]??source.interval_seconds)])).rows;
              }
            }
            const dates=added.map(r=>r.at).sort(),first=dates[0],last=dates.at(-1)!;
            if(added.length&&!report.dry_run)await record(conn,page.id,options.actor??'status-admin:import-kener-history','import_history','component',source.component_id,null,
              {source:MARKER,source_id:source.id,count:added.length,first,last,until,cutover:cutoff});
            // Update counters only after all statements in this chunk succeed.
            report.overlap_skipped+=overlap;report.imported+=added.length;report.duplicates_skipped+=eligible.length-added.length;
            if(added.length) {
              const previous=components.get(source.component_id);
              components.set(source.component_id,{component_id:source.component_id,name:source.name,imported:(previous?.imported??0)+added.length,
                first:previous&&previous.first<first?previous.first:first,last:previous&&previous.last>last?previous.last:last});
            }
          });
        };
        // Files group a tag's UTC day. Reading days in order and sorting each
        // batch bounds rollup rebuild work even when the export is shuffled.
        let batch:Row[]=[],source:Source|undefined;
        for(const file of files) {
          for await(const item of export_rows(path.join(dir,file))) {
            const row=item.value as Row;if(row.status==='NO_DATA')continue;
            const next=resolved.get(row.tag);if(!next)break;
            // Carry short days into the next partition instead of issuing an
            // INSERT for every sparse day. Never mix sources in a batch.
            if(source&&source.id!==next.id&&batch.length){await apply_batch(batch,source);batch=[];}
            source=next;batch.push(row);
            if(batch.length>=BATCH_SIZE){await apply_batch(batch,source);batch=[];}
          }
        }
        if(batch.length&&source)await apply_batch(batch,source);
      } finally {
        try {if(report.dry_run)await client.query(`DROP TABLE IF EXISTS ${seen}`);}
        finally {await client.query('SELECT pg_advisory_unlock(20029,hashtext($1))',[page.id]);}
      }
    });
    report.components=[...components.values()];return report;
  } finally {await rm(dir,{recursive:true,force:true});}
}
export function render_report(report:HistoryReport):string {
  return `import-kener-history: ${report.dry_run?'DRY RUN — no persistent writes; imported means would import':'applied'}\n${JSON.stringify(report,null,2)}\n`;
}
