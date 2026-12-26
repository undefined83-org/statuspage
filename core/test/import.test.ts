import {readFileSync} from 'node:fs';
import {it,expect} from 'vitest';
import {source_for,type Monitor} from '../src/import.ts';
import {HttpAssertion} from '../src/http_assertion.ts';
const monitor=(check:string,target:string|null,expect:string|null=null):Monitor=>({tag:'t',name:'t',type:'api',category:'Infra',check,target,expect});
it('bare HTTP and registry custom eval are faithful',()=>{expect(source_for(monitor('http','https://x/'))).toEqual({kind:'http',config:{url:'https://x/'},eval_faithful:true});expect(source_for(monitor('http','https://gitlab.x:5005/v2/','custom-eval'))).toEqual({kind:'http',config:{url:'https://gitlab.x:5005/v2/',expect_status_in:[401]},eval_faithful:true});});
it('unsupported eval is flagged and recognized status classes stay faithful',()=>{for(const rule of ['custom-eval','UP if body contains "ok"'])expect(source_for(monitor('http','https://x/',rule))?.eval_faithful).toBe(false);for(const rule of ['UP if 2xx-3xx','UP if 2xx-3xx/429'])expect(source_for(monitor('http','https://x/',rule))?.eval_faithful).toBe(true);});
it.each([
 [{kind:'javascript',value:'ok'},200], [{kind:'body_contains',value:'<html',on_mismatch:'down'},200],
 [{kind:'json_equals',path:[],value:'ok'},200],[{kind:'json_equals',path:'status',value:'ok'},200],
 [{kind:'json_equals',path:['status'],value:'ok'},null],[{kind:'json_equals',path:['status'],value:'ok'},99],
])('malformed assertion or missing exact status gate is flagged: %j',(assertion,expect_status)=>{const mapped=source_for({...monitor('http','https://status.example/api','custom-eval'),assertion,expect_status:expect_status as number|null})!;expect(mapped.eval_faithful).toBe(false);expect(mapped.config.assertion).toBeUndefined();});
it('TCP and TLS preserve host/port including Rust u16 edge behavior',()=>{expect(source_for(monitor('tcp','198.51.100.10:22'))).toEqual({kind:'tcp',config:{host:'198.51.100.10',port:22},eval_faithful:true});expect(source_for(monitor('tls-cert','status.example.test:443'))?.config).toEqual({host:'status.example.test',port:443});expect(source_for(monitor('tcp','x:0'))?.config.port).toBe(0);expect(source_for(monitor('tcp','x:65536'))).toBeNull();});
it('DNS carries expected values, type, resolver; absent options stay absent',()=>{expect(source_for({...monitor('dns','status.example.test'),expect_values:['203.0.113.10'],record:'A',nameserver:'1.1.1.1'})?.config).toEqual({host:'status.example.test',expect:['203.0.113.10'],record:'A',nameserver:'1.1.1.1'});expect(source_for(monitor('dns','internal.svc'))?.config).toEqual({host:'internal.svc'});});
it('unsupported kinds and missing targets do not map',()=>{for(const m of [monitor('ping','x'),monitor('http',null),monitor('tcp','no-port')])expect(source_for(m)).toBeNull();});
it('real fleet inventory maps with exact parity counts and faithful body evals',()=>{
 const monitors:Monitor[]=JSON.parse(readFileSync(new URL('../../docs/kener-inventory/kener_monitors_normalized.json',import.meta.url),'utf8'));
 const counts={http:0,tcp:0,tls:0,dns:0,groups:0};
 for(const m of monitors){if(m.type==='group'||m.check==='group-rollup'){counts.groups++;continue;}const mapped=source_for(m)!;expect(mapped).not.toBeNull();counts[mapped.kind]++;expect(mapped.eval_faithful,m.tag).toBe(true);}
 expect(counts).toEqual({http:14,tcp:6,tls:2,dns:2,groups:7});expect(source_for(monitors.find(m=>m.tag==='registry')!)?.config.expect_status_in).toEqual([401]);
});
it('HTTP assertions use strict fields, semantic constraints and Rust defaults',()=>{
 expect(HttpAssertion.parse({kind:'body_contains',value:'ok'})).toEqual({kind:'body_contains',value:'ok',on_mismatch:'major_outage'});
 expect(HttpAssertion.parse({kind:'json_string_status',path:['status'],statuses:{ok:'operational'}})).toMatchObject({on_unknown:'degraded',on_invalid:'major_outage'});
 for(const a of [{kind:'body_contains',value:''},{kind:'body_contains',value:'ok',extra:true},{kind:'json_equals',path:[''],value:'ok'},{kind:'json_string_status',path:['status'],statuses:{}}])expect(()=>HttpAssertion.parse(a)).toThrow();
});
it('monitor decoding validates required fields and integer bounds without guessing',async()=>{
 const {parse_monitors}=await import('../src/import.ts');
 expect(parse_monitors(JSON.stringify([monitor('http','https://x/')]))[0]).toMatchObject({tag:'t',type:'api',expect_status:null});
 expect(()=>parse_monitors('[{"tag":"t"}]')).toThrow('missing field `name`');
 expect(()=>parse_monitors(JSON.stringify([{...monitor('http','https://x/'),expect_status:65536}]))).toThrow('integer out of range');
});
