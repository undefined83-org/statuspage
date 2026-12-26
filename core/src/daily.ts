import type { Queryable } from './db.ts';
import { observedSecondsSoFar } from './uptime-queries.ts';
import { DAY_MS,midnight,date_string,windows_for_page,seconds_on,type Window } from './maintenance.ts';
export const SERIES_DAYS=90;
export const REQUIRED_COVERAGE=0.99;
export const DayStatus={Operational:'operational',Degraded:'degraded',PartialOutage:'partial_outage',MajorOutage:'major_outage',Unknown:'unknown'} as const;
export type DayStatus=typeof DayStatus[keyof typeof DayStatus];
export interface DayRollup {
  component_id: string; day: string; checks: number; operational_checks: number; worst_status: string | null;
  first_observed_at: Date; last_observed_at: Date; observed_seconds: number;
}
export interface Measured { checks: number; operational_checks: number; observed_seconds: number; first_observed_at: Date; last_observed_at: Date }
export interface DailyPoint { date: string; status: DayStatus; span_seconds: number; measured: Measured | null; maintenance_seconds: number }
export function classify(r: DayRollup | null,span_seconds: number): [DayStatus,Measured | null] {
  if(!r || r.checks<=0) return ['unknown',null];
  const measured: Measured={checks:r.checks,operational_checks:Math.max(0,r.operational_checks),observed_seconds:Math.min(Math.max(0,r.observed_seconds),span_seconds),first_observed_at:r.first_observed_at,last_observed_at:r.last_observed_at};
  const worst=r.worst_status;
  const status=worst==='major_outage'||worst==='partial_outage'||worst==='degraded'?worst
    :worst==='operational' && span_seconds>0 && measured.observed_seconds>=span_seconds*REQUIRED_COVERAGE?'operational':'unknown';
  return [status,measured];
}
export function series_dates(today: string,days: number): string[] {
  const end=+new Date(`${today}T00:00:00Z`);
  return Array.from({length:days},(_,i)=>date_string(new Date(end-(days-i-1)*DAY_MS)));
}
export function series(rollups: DayRollup[],now: Date,days: number): DailyPoint[] {
  const today=date_string(now),by_day=new Map(rollups.map(r=>[r.day,r]));
  return series_dates(today,days).map(date=>{
    const span_seconds=date===today?Math.min(86400,Math.max(1,Math.trunc((+now-midnight(now))/1000))):86400;
    const [status,measured]=classify(by_day.get(date)??null,span_seconds);
    return {date,status,span_seconds,measured,maintenance_seconds:0};
  });
}
export function with_maintenance(points: DailyPoint[],windows: Window[],component_id: string,now: Date): void {
  for(const p of points) p.maintenance_seconds=Math.min(seconds_on(windows,component_id,p.date,now),p.span_seconds);
}
export async function rollups_for_page(db: Queryable,page_id: string,component_ids: string[],now: Date,days: number): Promise<Map<string,DayRollup[]>> {
  const today=date_string(now),first=date_string(new Date(midnight(now)-(Math.max(days,1)-1)*DAY_MS));
  // date::text avoids node-postgres's local-time DATE parser; dates are UTC calendar keys.
  const {rows}=await db.query<DayRollup>(`SELECT component_id,day::text,checks,operational_checks,worst_status,
    first_observed_at,last_observed_at,${observedSecondsSoFar('$5')} AS observed_seconds
    FROM component_observation_days
    WHERE page_id=$1 AND component_id=ANY($2) AND day BETWEEN $3 AND $4`,[page_id,component_ids,first,today,now]);
  const out=new Map<string,DayRollup[]>();
  for(const r of rows) { if(!out.has(r.component_id)) out.set(r.component_id,[]); out.get(r.component_id)!.push(r); }
  return out;
}
export async function page_series(db: Queryable,page_id: string,component_ids: string[],now: Date,days: number): Promise<Map<string,DailyPoint[]>> {
  const rollups=await rollups_for_page(db,page_id,component_ids,now,days);
  const first=new Date(midnight(now)-(Math.max(days,1)-1)*DAY_MS);
  const windows=await windows_for_page(db,page_id,first,now);
  return new Map(component_ids.map(id=>{ const points=series(rollups.get(id)??[],now,days); with_maintenance(points,windows,id,now); return [id,points]; }));
}
