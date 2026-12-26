import {it,expect} from 'vitest';
import {classify,series,with_maintenance,SERIES_DAYS,type DayRollup} from '../src/daily.ts';
const now=new Date('2026-10-01T12:00:00Z');
const rollup=(day:string,worst_status:string|null,checks:number,observed_seconds:number):DayRollup=>({component_id:'c',day,worst_status,checks,observed_seconds,operational_checks:worst_status==='operational'?checks:0,first_observed_at:new Date(day+'T00:00:00Z'),last_observed_at:new Date(day+'T00:00:00Z')});
it('series is exactly requested consecutive ascending UTC dates; unobserved are gaps',()=>{const s=series([],now,SERIES_DAYS);expect(s).toHaveLength(90);expect(s[0].date).toBe('2026-07-04');expect(s.at(-1)?.date).toBe('2026-10-01');for(let i=1;i<s.length;i++)expect(+new Date(s[i].date)-+new Date(s[i-1].date)).toBe(86400000);expect(s.every(p=>p.status==='unknown'&&p.measured===null)).toBe(true);});
it('window follows requested length including zero',()=>{expect(series([],now,7)).toHaveLength(7);expect(series([],now,1)[0].date).toBe('2026-10-01');expect(series([],now,0)).toEqual([]);});
it('unobserved day between green days is an explicit gap',()=>{const s=series([rollup('2026-09-28','operational',1440,86400),rollup('2026-09-30','operational',1440,86400)],now,90);expect(s.find(p=>p.date==='2026-09-29')).toMatchObject({status:'unknown',measured:null});expect(s.find(p=>p.date==='2026-09-28')?.status).toBe('operational');expect(s.filter(p=>p.measured!==null)).toHaveLength(2);});
it('partly measured green day is unknown but reports measurements',()=>{const [status,m]=classify(rollup('2026-09-29','operational',360,21600),86400);expect(status).toBe('unknown');expect(m).toMatchObject({observed_seconds:21600,checks:360});});
it('coverage threshold is exactly 99%',()=>{for(const [seconds,status] of [[85536,'operational'],[85535,'unknown']] as const)expect(classify(rollup('2026-09-29','operational',10,seconds),86400)[0]).toBe(status);});
it('observed problems are reported regardless of coverage',()=>{for(const status of ['degraded','partial_outage','major_outage']){const [s,m]=classify(rollup('2026-09-29',status,3,540),86400);expect(s).toBe(status);expect(m).not.toBeNull();}});
it('maintenance-only is no evidence of uptime',()=>{const [s,m]=classify(rollup('2026-09-29',null,5,86400),86400);expect(s).toBe('unknown');expect(m).not.toBeNull();});
it('today is judged only on elapsed time; coverage is clipped to now',()=>{let p=series([rollup('2026-10-01','operational',720,43200)],now,90).at(-1)!;expect(p.span_seconds).toBe(43200);expect(p.status).toBe('operational');p=series([rollup('2026-10-01','operational',720,43380)],now,90).at(-1)!;expect(p.measured?.observed_seconds).toBe(43200);expect(series([rollup('2026-10-01','operational',360,21600)],now,90).at(-1)?.status).toBe('unknown');});
it('rows outside window are ignored',()=>{expect(series([rollup('2026-01-01','major_outage',1,60)],now,90).every(p=>p.measured===null)).toBe(true);});
it('maintenance annotates days without changing status or measurements',()=>{
 const s=series([rollup('2026-09-30','operational',1440,86400)],now,90),before=s.map(p=>[p.status,p.measured]);
 const w=(day:string,ids:string[])=>({start:new Date(day+'T02:00:00Z'),end:new Date(day+'T02:45:00Z'),component_ids:ids});
 with_maintenance(s,[w('2026-09-29',['c']),w('2026-09-30',[]),w('2026-09-28',['other'])],'c',now);
 expect(s.map(p=>[p.status,p.measured])).toEqual(before);expect(s.find(p=>p.date==='2026-09-29')).toMatchObject({status:'unknown',maintenance_seconds:2700});expect(s.find(p=>p.date==='2026-09-30')).toMatchObject({status:'operational',maintenance_seconds:2700});expect(s.find(p=>p.date==='2026-09-28')?.maintenance_seconds).toBe(0);
});
