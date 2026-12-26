import type { Queryable } from './db.ts';
import { calendarDate } from './dates.ts';
export const DAY_MS = 86_400_000;
export const UPCOMING_HORIZON = 7 * DAY_MS; // durations in this module are milliseconds
export const MAX_INTERVAL = 99;
const MAX_SPAN = 400 * DAY_MS;
const CODES = ['MO','TU','WE','TH','FR','SA','SU'] as const;
const NAMES = ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
export type Freq = 'DAILY' | 'WEEKLY';
export const Freq = { Daily: 'DAILY', Weekly: 'WEEKLY' } as const;
export type Weekday = typeof CODES[number];
const weekday = (d: Date) => (d.getUTCDay() + 6) % 7;
export const midnight = (d: Date) => { const copy = new Date(+d); return copy.setUTCHours(0,0,0,0); };
export const date_string = (d: Date, zone = 'UTC') => calendarDate(d, zone);
export class RruleError extends Error {
  readonly code: string;
  constructor(code: string, value = '') {
    const messages: Record<string,string> = {
      rrule_empty: 'the recurrence rule is empty',
      rrule_malformed: `recurrence rule part '${value}' is not NAME=VALUE (uppercase, no spaces)`,
      rrule_duplicate_part: `recurrence rule part ${value} appears more than once`,
      rrule_missing_freq: 'the recurrence rule has no FREQ',
      rrule_unsupported_freq: `FREQ=${value} is not supported; use DAILY or WEEKLY`,
      rrule_unsupported_part: `recurrence rule part ${value} is not supported; only FREQ, INTERVAL and BYDAY are`,
      rrule_bad_interval: 'INTERVAL must be a whole number from 1 to 99',
      rrule_bad_byday: 'BYDAY must list MO, TU, WE, TH, FR, SA or SU, comma-separated, each at most once',
      rrule_weekly_needs_byday: 'FREQ=WEEKLY needs BYDAY',
      rrule_byday_needs_weekly: 'BYDAY is only supported with FREQ=WEEKLY',
      rrule_start_not_on_byday: 'the first window must start on one of the BYDAY days (UTC)',
      rrule_window_overlaps: 'the window must be shorter than the time between two occurrences',
    };
    super(messages[code] ?? code); this.name='RruleError'; this.code=code;
  }
}
export class Rrule {
  freq: Freq; interval: number; by_day: Weekday[];
  constructor(freq: Freq,interval=1,by_day: Weekday[]=[]) { this.freq=freq; this.interval=interval; this.by_day=by_day; }
  static parse(raw: string): Rrule {
    if (!raw) throw new RruleError('rrule_empty');
    let freq: Freq | undefined, interval: number | undefined, by_day: Weekday[] | undefined;
    const seen = new Set<string>();
    for (const part of raw.split(';')) {
      const match = /^([A-Z]+)=([A-Z0-9,]+)$/.exec(part);
      if (!match || match[0] !== part) throw new RruleError('rrule_malformed',part);
      const [,name,value] = match;
      if (!['FREQ','INTERVAL','BYDAY'].includes(name)) throw new RruleError('rrule_unsupported_part',name);
      if (seen.has(name)) throw new RruleError('rrule_duplicate_part',name);
      seen.add(name);
      if (name==='FREQ') {
        if (value!=='DAILY' && value!=='WEEKLY') throw new RruleError('rrule_unsupported_freq',value);
        freq=value;
      } else if (name==='INTERVAL') {
        if (!/^[1-9][0-9]*$/.test(value) || Number(value)>MAX_INTERVAL) throw new RruleError('rrule_bad_interval');
        interval=Number(value);
      } else {
        const days=value.split(',');
        if (days.some(d=>!CODES.includes(d as Weekday)) || new Set(days).size!==days.length) throw new RruleError('rrule_bad_byday');
        by_day=(days as Weekday[]).sort((a,b)=>CODES.indexOf(a)-CODES.indexOf(b));
      }
    }
    if (!freq) throw new RruleError('rrule_missing_freq');
    if (freq==='WEEKLY' && !by_day) throw new RruleError('rrule_weekly_needs_byday');
    if (freq==='DAILY' && by_day) throw new RruleError('rrule_byday_needs_weekly');
    return new Rrule(freq,interval??1,by_day??[]);
  }
  canonical(): string {
    return `FREQ=${this.freq}${this.interval===1?'':`;INTERVAL=${this.interval}`}${this.by_day.length?`;BYDAY=${this.by_day.join(',')}`:''}`;
  }
  min_gap(): number {
    if (this.freq==='DAILY') return this.interval*DAY_MS;
    const days=this.by_day.map(d=>CODES.indexOf(d));
    let gap=7*this.interval-(days.at(-1)??0)+(days[0]??0);
    for(let i=1;i<days.length;i++) gap=Math.min(gap,days[i]-days[i-1]);
    return gap*DAY_MS;
  }
}
export interface Occurrence { start: Date; end: Date }
export class Series {
  rule: Rrule; start: Date; duration: number;
  constructor(rule: Rrule,start: Date,end: Date) {
    if (rule.freq==='WEEKLY' && !rule.by_day.includes(CODES[weekday(start)])) throw new RruleError('rrule_start_not_on_byday');
    const duration=+end-+start;
    if (!Number.isFinite(duration) || duration<=0 || duration>rule.min_gap()) throw new RruleError('rrule_window_overlaps');
    this.rule=rule; this.start=start; this.duration=duration;
  }
  static new(rule: Rrule,start: Date,end: Date): Series { return new Series(rule,start,end); }
  static from_stored(rule: string,start: Date,end: Date): Series { return new Series(Rrule.parse(rule),start,end); }
  private on(day: number): boolean {
    const first=midnight(this.start); if(day<first) return false;
    if(this.rule.freq==='DAILY') return ((day-first)/DAY_MS)%this.rule.interval===0;
    const d=new Date(day);
    const weeks=((day-weekday(d)*DAY_MS)-(first-weekday(this.start)*DAY_MS))/(7*DAY_MS);
    return this.rule.by_day.includes(CODES[weekday(d)]) && weeks%this.rule.interval===0;
  }
  occurrences(from: Date,to: Date): Occurrence[] {
    const until=Math.min(+to,+from+MAX_SPAN); if(until<=+from) return [];
    const out: Occurrence[]=[];
    const time=+this.start-midnight(this.start);
    for(let day=midnight(new Date(+from-this.duration)),last=midnight(new Date(until));day<=last;day+=DAY_MS) {
      if(!this.on(day)) continue;
      const start=day+time,end=start+this.duration;
      if(start<until && end>+from) out.push({start:new Date(start),end:new Date(end)});
    }
    return out;
  }
  current(now: Date): Occurrence | null { return this.occurrences(now,new Date(+now+1000)).find(o=>o.start<=now && now<o.end)??null; }
  next_after(now: Date,horizon: number): Occurrence | null { return this.occurrences(now,new Date(+now+horizon)).find(o=>o.start>now)??null; }
  describe(): string {
    const at=`${String(this.start.getUTCHours()).padStart(2,'0')}:${String(this.start.getUTCMinutes()).padStart(2,'0')} UTC`;
    const minutes=Math.trunc(this.duration/60000),h=Math.trunc(minutes/60),m=minutes%60;
    const lasting=h===0?`${m} min`:m===0?`${h} h`:`${h} h ${m} min`;
    const days=this.rule.by_day.map(d=>NAMES[CODES.indexOf(d)]).join(', ');
    const cadence=this.rule.freq==='DAILY'?(this.rule.interval===1?'Daily':`Every ${this.rule.interval} days`)
      :(this.rule.interval===1?`Weekly on ${days}`:`Every ${this.rule.interval} weeks on ${days}`);
    return `${cadence} at ${at} for ${lasting}`;
  }
}
export interface PublicWindow extends Occurrence { status: string; recurrence: string | null }
export function public_windows(rrule: string | null,status: string,start: Date,end: Date,now: Date): PublicWindow[] {
  if(rrule===null) return (['in_progress','verifying'].includes(status) || (status==='scheduled' && end>=now))
    ?[{start,end,status,recurrence:null}]:[];
  if(status!=='scheduled') return [];
  const series=Series.from_stored(rrule,start,end),recurrence=series.describe(),out: PublicWindow[]=[];
  const current=series.current(now),next=series.next_after(now,UPCOMING_HORIZON);
  if(current) out.push({...current,status:'in_progress',recurrence});
  if(next) out.push({...next,status:'scheduled',recurrence});
  return out;
}
export interface Window extends Occurrence { component_ids: string[] }
export function happened(rrule: string | null,status: string,start: Date,end: Date,now: Date): [Date,Date] | null {
  let span: [Date,Date] | null=null;
  if(rrule===null) {
    if(['in_progress','verifying'].includes(status)) span=[start,now];
    else if(status==='completed') span=[start,end];
  } else if(status==='scheduled') { const o=Series.from_stored(rrule,start,end).current(now); if(o) span=[o.start,now]; }
  if(!span) return null;
  const b=new Date(Math.min(+span[1],+now)); return span[0]<b?[span[0],b]:null;
}
export function seconds_on(windows: Window[],component: string,date: string,now: Date): number {
  const d0=+new Date(`${date}T00:00:00Z`),d1=Math.min(d0+DAY_MS,+now);
  if(d1<=d0) return 0;
  const spans=windows.filter(w=>!w.component_ids.length || w.component_ids.includes(component))
    .map(w=>[Math.max(+w.start,d0),Math.min(+w.end,d1)]).filter(([a,b])=>a<b).sort(([a,b],[c,d])=>a-c||b-d);
  let total=0,reach=-Infinity;
  for(const [a,b] of spans) { total+=Math.max(0,b-Math.max(a,reach)); reach=Math.max(reach,b); }
  return Math.min(86400,Math.max(0,Math.trunc(total/1000)));
}
export async function windows_for_page(db: Queryable,page_id: string,from: Date,now: Date): Promise<Window[]> {
  const {rows}=await db.query(`SELECT m.id,m.rrule,m.status,m.scheduled_start,m.scheduled_end,
    coalesce((SELECT array_agg(mc.component_id) FROM maintenance_components mc
      WHERE mc.maintenance_id=m.id AND mc.page_id=m.page_id),'{}'::uuid[]) AS component_ids
    FROM maintenances m WHERE m.page_id=$1 AND NOT m.public_hidden AND m.scheduled_start<$3
      AND (m.rrule IS NOT NULL OR m.status IN ('in_progress','verifying') OR m.scheduled_end>$2)`,[page_id,from,now]);
  const out: Window[]=[];
  for(const row of rows) {
    try {
      const span=happened(row.rrule,row.status,row.scheduled_start,row.scheduled_end,now);
      if(span && span[1]>from) out.push({start:span[0],end:span[1],component_ids:row.component_ids});
    } catch(error) { if(!(error instanceof RruleError)) throw error; console.error('stored rrule does not parse',row.id,error.message); }
  }
  const {rows:recorded}=await db.query(`SELECT o.maintenance_id,o.starts_at AS start,o.ends_at AS end,
    coalesce((SELECT array_agg(mc.component_id) FROM maintenance_components mc
      WHERE mc.maintenance_id=o.maintenance_id AND mc.page_id=o.page_id),'{}'::uuid[]) AS component_ids
    FROM maintenance_occurrences o JOIN maintenances m ON m.id=o.maintenance_id
    WHERE o.page_id=$1 AND NOT m.public_hidden AND o.starts_at<$3 AND o.ends_at>$2`,[page_id,from,now]);
  out.push(...recorded.map(r=>({start:r.start,end:new Date(Math.min(+r.end,+now)),component_ids:r.component_ids})));
  return out;
}
