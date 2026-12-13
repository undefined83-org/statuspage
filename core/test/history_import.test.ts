import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {describe,it,expect} from 'vitest';
import {CadenceHistogram,export_rows,import_history,timestamp} from '../src/history_import.ts';
import type {Queryable} from '../src/db.ts';

async function fixture(text:string,fn:(file:string)=>Promise<void>) {
  const dir=await mkdtemp(path.join(os.tmpdir(),'history-parser-'));
  try {const file=path.join(dir,'export');await writeFile(file,text);await fn(file);}
  finally {await rm(dir,{recursive:true,force:true});}
}
describe('history timestamps',()=>{
  it.each([1785196800,1785196800000,'1785196800','1785196800000','2026-07-28T00:00:00Z','2026-07-28T03:00:00+03:00'])('normalizes %s',value=>{
    expect(timestamp(value)).toBe('2026-07-28T00:00:00.000000Z');
  });
  it('preserves microseconds and milliseconds',()=>{
    expect(timestamp('2026-07-28T03:00:00.123456+03:00')).toBe('2026-07-28T00:00:00.123456Z');
    expect(timestamp(1785196800123)).toBe('2026-07-28T00:00:00.123000Z');
  });
  it.each(['2026-02-30T00:00:00Z','2026-07-28','2026-07-28T00:00:00','2026-07-28T24:00:00Z',
    '2026-07-28T00:00:00.1234567Z','2026-07-28T00:00:60Z','2026-07-28T00:00:00+24:00',null,Infinity,1.5])('rejects %s with a code and line',value=>{
    expect(()=>timestamp(value,42)).toThrow('Timestamp at line 42');
  });
  it('requires RFC3339 for until',()=>expect(()=>timestamp('1785196800',0,true)).toThrow('Timestamp'));
});
it('parses BOM/CRLF CSV, quoted commas, escaped quotes and multiline type with original line numbers',async()=>{
  await fixture('\uFEFFtag,timestamp,status,latency,type\r\nalpha,1785196800,up,,"REALTIME, ""quoted""\r\nvalue"\r\nbeta,1785196801,down,12,DEFAULT\r\n',async file=>{
    const rows=[];for await(const row of export_rows(file))rows.push(row);
    expect(rows).toEqual([
      {line:2,value:{tag:'alpha',timestamp:'1785196800',status:'up',latency:'',type:'REALTIME, "quoted"\nvalue'}},
      {line:4,value:{tag:'beta',timestamp:'1785196801',status:'down',latency:'12',type:'DEFAULT'}}
    ]);
  });
});
it.each([
  ['tag,timestamp,status\na,1,"UP\n','CSV',2],
  ['tag,timestamp,status\na,1,U"P\n','CSV',2],
  ['tag,status\na,UP\n','CSVHeader',1],
  ['tag,timestamp,status\na,1\n','CSV',2],
  ['{"tag":"a"}\n{bad}\n','JSON',2],
])('reports malformed export records',async(text,code,line)=>{
  await fixture(String(text),async file=>{
    const errors=[];for await(const row of export_rows(file))if(row.error)errors.push(row.error);
    expect(errors).toHaveLength(1);expect(errors[0]).toMatchObject({code,line});
  });
});
it('finishes full validation before any database operation, including requested migrations',async()=>{
  const row={tag:'alpha',timestamp:1785196800,status:'UP'};
  await fixture(JSON.stringify(row)+'\n'+JSON.stringify({...row,status:'mystery'})+'\n',async file=>{
    let calls=0;const db={query:()=>{calls++;throw Error('database must not be touched');}} as unknown as Queryable;
    await expect(import_history(db,{file,page:'fleet',migrate:true})).rejects.toMatchObject({code:'Status',line:2});
    expect(calls).toBe(0);
  });
});

it.each([
 [{tag:'alpha',timestamp:1785196800,status:'UP',latency:'not a number'},'Latency'],
 [{tag:'alpha',timestamp:1785196800,status:'UP',latency:-1},'Latency'],
 [{tag:'alpha',timestamp:1785196800,status:'UP',type:{}},'Type'],
 [{tag:'',timestamp:1785196800,status:'UP'},'MonitorTag'],
 [{tag:'alpha',timestamp:'2026-02-30T00:00:00Z',status:'UP'},'Timestamp'],
])('validates the whole row before writes',async(row,code)=>{
 await fixture(JSON.stringify(row),async file=>{
  let calls=0;const db={query:()=>{calls++;throw Error('must not query');}} as unknown as Queryable;
  await expect(import_history(db,{file,page:'fleet'})).rejects.toMatchObject({code,line:1});expect(calls).toBe(0);
 });
});

describe('history cadence mode',()=>{
  const at=(seconds:number)=>timestamp(1785196800+seconds);
  it('uses the most common positive distinct gap, regardless of row order or duplicates',()=>{
    const h=new CadenceHistogram();
    h.add_day([1500,0,300,300,1200,600].map(at));
    expect(h.seconds()).toBe(300); // 300,300,600,300
  });
  it('breaks tied modes toward the smaller gap, including the gap across days',()=>{
    const h=new CadenceHistogram();
    h.add_day([86100,85800].map(at)); // 300
    h.add_day([86700,87000].map(at)); // 600 across midnight, then 300
    h.add_day([87600].map(at)); // 600; tie -> 300
    expect(h.seconds()).toBe(300);
  });
  it('cannot infer cadence from a single distinct timestamp',()=>{
    const h=new CadenceHistogram();expect(h.seconds()).toBeNull();
    h.add_day([at(0),at(0)]);expect(h.seconds()).toBeNull();
  });
  it('chooses the exact microsecond mode before rounding to positive integer seconds',()=>{
    const h=new CadenceHistogram();
    h.add_day(['2026-07-28T00:00:00.123457Z','2026-07-28T00:00:00.123456Z']);
    expect(h.seconds()).toBe(1);
  });
});
