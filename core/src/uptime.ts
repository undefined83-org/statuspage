import { classify, REQUIRED_COVERAGE, type DayRollup } from './daily.ts';
import { calendarDate, Temporal } from './dates.ts';
export const TARGETS = [99.5, 99.9, 99.95, 99.99];
export const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];
export interface HistoryDay {
  date: string; kind: 'day'|'before'|'future'; status: string; spanMin: number;
  checks: number; op: number; observed: [number,number][]; measured: boolean;
  min: {major:number;partial:number;degraded:number;maint:number};
}
export interface DurationRollup extends DayRollup { major_seconds:number; partial_seconds:number; degraded_seconds:number }
export function historyDay(date:string, since:string, row:DurationRollup|undefined, now:Date): HistoryDay {
  const start=+new Date(date+'T00:00:00Z'), sinceAt=+new Date(since);
  // Whole seconds, as the 90-day bar and the SQL coverage readers count them.
  const span=Math.max(0,Math.trunc((Math.min(start+86400000,+now)-start)/1000));
  const todayUtc = calendarDate(now, 'UTC');
  const kind = Temporal.PlainDate.compare(date, todayUtc) > 0
    ? 'future'
    : start + 86400000 <= sinceAt
      ? 'before'
      : 'day';
  const [status, measured]=classify(row??null,span);
  // Incomplete days contribute neither downtime nor up time to an SLA.
  const full=span>0 && !!measured && measured.observed_seconds>=span*REQUIRED_COVERAGE;
  // Status durations lie inside the observed spans, but today's stored ones also
  // cover vouched time still ahead of now (status-page#40). Keep them within the
  // observed time that has passed, worst status first as the sweep assigns them,
  // so downtime never exceeds the observed time it is a share of.
  const cap=measured?.observed_seconds??0;
  const major=Math.min(Math.max(0,row?.major_seconds??0),cap);
  const partial=Math.min(Math.max(0,row?.partial_seconds??0),cap-major);
  const degraded=Math.min(Math.max(0,row?.degraded_seconds??0),cap-major-partial);
  return {date,kind,status,spanMin:span/60,checks:measured?.checks??0,op:measured?.operational_checks??0,
    observed:full?[[0,Math.min(span,measured!.observed_seconds)/60]]:[], measured:!!measured,
    min:{major:full?major/60:0,partial:full?partial/60:0,degraded:degraded/60,maint:0}};
}
export function agg(days:HistoryDay[]) {
  const t={checks:0,op:0,ourPct:null as number|null,degraded:0,partial:0,major:0,maint:0,observedMin:0,spanMin:0,unknownDays:0,noDataDays:0,measuredDays:0,beforeDays:0,futureDays:0,dayCount:0};
  for(const d of days) {
    if(d.kind==='before'){t.beforeDays++;continue;} if(d.kind==='future'){t.futureDays++;continue;}
    t.dayCount++;t.spanMin+=d.spanMin;t.checks+=d.checks;t.op+=d.op;
    if(d.observed.length){t.major+=d.min.major;t.partial+=d.min.partial;}t.degraded+=d.min.degraded;t.maint+=d.min.maint;
    t.observedMin+=d.observed.reduce((n,[a,b])=>n+b-a,0);
    if(!d.measured)t.noDataDays++;else if(!d.observed.length)t.unknownDays++;else t.measuredDays++;
  }
  if(t.checks)t.ourPct=t.op/t.checks*100;return t;
}
export function sla(days:HistoryDay[]) {
  const s=agg(days),down=s.major+0.3*s.partial,obs=s.observedMin;
  return {s,pct:obs?(1-down/obs)*100:null,down,obs,span:s.spanMin,coverage:s.spanMin?obs/s.spanMin:0,dec:obs>=100000?3:obs>=10000?2:1};
}
export type Sla=ReturnType<typeof sla>;
export const allowed=(r:Sla,target:number)=>(100-target)/100*r.obs;
export const verdict=(r:Sla,target:number)=>r.pct===null||r.obs<7*1440?null:r.pct>=target?'met':'missed';
export function exhausted(days:HistoryDay[],target:number) {const a=allowed(sla(days),target);let cum=0;for(const d of days){cum+=d.min.major+.3*d.min.partial;if(cum>a+1e-9)return d.date;}return null;}
export function fmtSla(r:Sla) {if(r.pct===null)return '—';if(!r.down)return '100%';const f=10**r.dec;return `${(Math.floor(r.pct*f)/f).toFixed(r.dec)}%`;}
export const pctHome=(p:number|null)=>p===null?'—':`${(p>=100?100:Math.min(p,99.99)).toFixed(2)}%`;
export const cellKind=(p:number|null)=>p===null?'none':p>=99.5?'ok':p>=98?'warn':p>=95?'partial':'major';
export const daysIn=(ym:string)=>new Date(Date.UTC(+ym.slice(0,4),+ym.slice(5,7),0)).getUTCDate();
export function addM(ym:string,k:number){const d=new Date(Date.UTC(+ym.slice(0,4),+ym.slice(5,7)-1+k,1));return d.toISOString().slice(0,7);}
export const diffM=(a:string,b:string)=>(+b.slice(0,4)-+a.slice(0,4))*12+(+b.slice(5,7)-+a.slice(5,7));
export const fmtMonth=(ym:string,short=false)=>`${short?MONTHS[+ym.slice(5,7)-1].slice(0,3):MONTHS[+ym.slice(5,7)-1]} ${ym.slice(0,4)}`;
export const fmtDate=(d:string)=>`${MONTHS[+d.slice(5,7)-1].slice(0,3)} ${+d.slice(8,10)}, ${d.slice(0,4)}`;
export const fmtDay=(d:string)=>`${MONTHS[+d.slice(5,7)-1].slice(0,3)} ${+d.slice(8,10)}`;
export function dur(min:number){min=Math.round(min);if(min<=0)return '0m';const d=Math.floor(min/1440),h=Math.floor(min%1440/60),m=min%60;return d?h?`${d}d ${h}h`:`${d}d`:h?m?`${h}h ${m}m`:`${h}h`:`${m}m`;}
