import {describe,it,expect} from 'vitest';
import {agg,sla,allowed,exhausted,historyDay,fmtSla,type HistoryDay} from '../src/uptime.ts';
const day=(date:string,major=0,partial=0,full=true):HistoryDay=>({date,kind:'day',status:'operational',spanMin:1440,observed:full?[[0,1440]]:[],checks:1440,op:1440,measured:true,min:{major:full?major:0,partial:full?partial:0,degraded:0,maint:0}});
describe('year lens SLA',()=>{
 it('uses measured period times the target, major in full and partial at 30%',()=>{const r=sla([day('2025-01-01',60,100)]);expect(r.down).toBe(90);expect(allowed(r,99.5)).toBeCloseTo(7.2);expect(r.pct).toBe(93.75);});
 it('excludes incomplete days from both downtime and measured up time',()=>{const now=new Date('2025-01-01T23:59:59Z');const d=historyDay('2025-01-01','2025-01-01', {component_id:'c',day:'2025-01-01',checks:10,operational_checks:0,worst_status:'major_outage',first_observed_at:now,last_observed_at:now,observed_seconds:600,major_seconds:600,partial_seconds:0,degraded_seconds:0},now);expect(d.observed).toEqual([]);expect(sla([d]).pct).toBeNull();expect(sla([d]).down).toBe(0);});
 it('counts a fully observed day as measured at a fractional second after midnight',()=>{const now=new Date('2026-03-01T00:00:30.900Z'),r={component_id:'c',day:'2026-03-01',checks:1,operational_checks:1,worst_status:'operational',first_observed_at:new Date('2026-03-01T00:00:00Z'),last_observed_at:new Date('2026-03-01T00:00:00Z'),observed_seconds:30,major_seconds:0,partial_seconds:0,degraded_seconds:0};const d=historyDay(r.day,r.day,r,now);expect(d.status).toBe('operational');expect(d.observed).toEqual([[0,0.5]]);});
 it('uses only elapsed UTC current-year time and excludes future days',()=>{const now=new Date('2026-01-01T12:00:00Z'),r={component_id:'c',day:'2026-01-01',checks:720,operational_checks:720,worst_status:'operational',first_observed_at:new Date('2026-01-01'),last_observed_at:now,observed_seconds:43200,major_seconds:0,partial_seconds:0,degraded_seconds:0};const s=sla([historyDay(r.day,r.day,r,now),historyDay('2026-01-02',r.day,undefined,now)]);expect(s.obs).toBe(720);expect(allowed(s,99.9)).toBeCloseTo(.72);});
 it('finds the first date cumulative downtime exceeds the final period allowance',()=>{const days=Array.from({length:10},(_,i)=>day(`2025-01-${String(i+1).padStart(2,'0')}`,i===4?10:i===8?10:0));expect(exhausted(days,99.9)).toBe('2025-01-09');expect(exhausted(days,99.5)).toBeNull();});
 it('truncates SLA figures without rounding up to a target',()=>{const r=sla(Array.from({length:365},()=>day('2025-01-01',1.45)));expect(fmtSla(r)).toBe('99.899%');});
 it('keeps today\'s stored whole-day durations within the elapsed span (#40)',()=>{const now=new Date('2026-03-02T00:01:00Z'),r={component_id:'c',day:'2026-03-02',checks:1,operational_checks:0,worst_status:'major_outage',first_observed_at:new Date('2026-03-02T00:00:00Z'),last_observed_at:new Date('2026-03-02T00:00:00Z'),observed_seconds:180,major_seconds:180,partial_seconds:120,degraded_seconds:60};const d=historyDay(r.day,r.day,r,now);expect(d.min).toMatchObject({major:1,partial:0,degraded:0});const s=sla([d]);expect(s.down).toBe(1);expect(s.pct).toBe(0);});
 it('never counts more downtime than the observed time that has passed (#40 review)',()=>{const now=new Date('2026-03-02T00:01:40Z'),r={component_id:'c',day:'2026-03-02',checks:1,operational_checks:0,worst_status:'major_outage',first_observed_at:new Date('2026-03-02T00:00:01Z'),last_observed_at:new Date('2026-03-02T00:00:01Z'),observed_seconds:99,major_seconds:180,partial_seconds:0,degraded_seconds:0};const d=historyDay(r.day,r.day,r,now);expect(d.min.major).toBeCloseTo(99/60);const s=sla([d]);expect(s.pct).toBe(0);});
 it('does not mark the first sub-second of a UTC day as a measured SLA day when span is zero', () => {
  const now = new Date('2026-03-01T00:00:00.500Z');
  const r = {
    component_id: 'c', day: '2026-03-01', checks: 1, operational_checks: 1,
    worst_status: 'operational', first_observed_at: new Date('2026-03-01T00:00:00Z'),
    last_observed_at: new Date('2026-03-01T00:00:00Z'), observed_seconds: 60,
    major_seconds: 0, partial_seconds: 0, degraded_seconds: 0,
  };
  const d = historyDay(r.day, r.day, r, now);
  expect(d.status).toBe('unknown');
  expect(d.observed).toEqual([]);
  expect(agg([d])).toMatchObject({ measuredDays: 0, unknownDays: 1 });
 });
});
