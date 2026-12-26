import {it,expect} from 'vitest';
import {Rrule,Series,public_windows,happened,seconds_on,UPCOMING_HORIZON,DAY_MS} from '../src/maintenance.ts';
const d=(s:string)=>new Date(s.includes('T')?s:`${s}T00:00:00Z`);
const series=(rule:string,start:string,minutes:number)=>{const at=d(start);return Series.from_stored(rule,at,new Date(+at+minutes*60000));};
it('accepted rules parse to their canonical form',()=>{
  for(const [raw,canonical] of [['FREQ=DAILY','FREQ=DAILY'],['INTERVAL=1;FREQ=DAILY','FREQ=DAILY'],['BYDAY=SU,MO;FREQ=WEEKLY;INTERVAL=2','FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,SU'],['FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR,SA,SU','FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR,SA,SU'],['FREQ=DAILY;INTERVAL=99','FREQ=DAILY;INTERVAL=99']]) {
    const rule=Rrule.parse(raw);expect(rule.canonical()).toBe(canonical);expect(Rrule.parse(canonical)).toEqual(rule);
  }
});
it.each([
  ['','rrule_empty'],['FREQ=MONTHLY','rrule_unsupported_freq'],['FREQ=HOURLY','rrule_unsupported_freq'],['FREQ=YEARLY','rrule_unsupported_freq'],
  ['freq=daily','rrule_malformed'],['RRULE:FREQ=DAILY','rrule_malformed'],['FREQ=DAILY;','rrule_malformed'],['FREQ = DAILY','rrule_malformed'],
  ['FREQ=DAILY;FREQ=DAILY','rrule_duplicate_part'],['FREQ=WEEKLY;BYDAY=SU;BYDAY=MO','rrule_duplicate_part'],['INTERVAL=2','rrule_missing_freq'],
  ['FREQ=DAILY;COUNT=5','rrule_unsupported_part'],['FREQ=DAILY;UNTIL=20261231T000000Z','rrule_unsupported_part'],['FREQ=DAILY;BYHOUR=2','rrule_unsupported_part'],['FREQ=WEEKLY;BYDAY=SU;WKST=SU','rrule_unsupported_part'],
  ...['0','100','02','X'].map(n=>[`FREQ=DAILY;INTERVAL=${n}`,'rrule_bad_interval']),
  ...['XX','1SU','SU,SU','SU,'].map(n=>[`FREQ=WEEKLY;BYDAY=${n}`,'rrule_bad_byday']),
  ['FREQ=WEEKLY','rrule_weekly_needs_byday'],['FREQ=WEEKLY;INTERVAL=2','rrule_weekly_needs_byday'],['FREQ=DAILY;BYDAY=MO','rrule_byday_needs_weekly'],
])('refuses %s with %s',(raw,code)=>{try{Rrule.parse(raw);throw Error('accepted');}catch(e){expect(e).toMatchObject({code});}});
it('anchors are on the rule; adjacent windows are allowed, overlaps refused',()=>{
  expect(()=>series('FREQ=WEEKLY;BYDAY=SU','2026-10-04T03:30:00Z',30)).not.toThrow();
  expect(()=>series('FREQ=WEEKLY;BYDAY=SU','2026-10-06T03:30:00Z',30)).toThrow(expect.objectContaining({code:'rrule_start_not_on_byday'}));
  expect(()=>series('FREQ=DAILY','2026-10-04T03:30:00Z',1440)).not.toThrow();
  expect(()=>series('FREQ=DAILY','2026-10-04T03:30:00Z',1500)).toThrow(expect.objectContaining({code:'rrule_window_overlaps'}));
  expect(()=>series('FREQ=WEEKLY;INTERVAL=3;BYDAY=MO,TU','2026-10-05',1800)).toThrow(expect.objectContaining({code:'rrule_window_overlaps'}));
  expect(()=>series('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO','2026-10-05',13*1440)).not.toThrow();
});
it('daily UTC occurrences do not move at DST and never precede the anchor',()=>{
  const s=series('FREQ=DAILY','2026-03-01T02:00:00Z',45),occ=s.occurrences(d('2026-03-01'),d('2026-04-01'));
  expect(occ).toHaveLength(31);expect(occ.every(o=>o.start.getUTCHours()===2 && o.start.getUTCMinutes()===0 && +o.end-+o.start===45*60000)).toBe(true);
  expect(occ[28].start).toEqual(d('2026-03-29T02:00:00Z'));expect(s.occurrences(d('2026-02-01'),d('2026-03-01T02:00:00Z'))).toEqual([]);
});
it.each([
  ['FREQ=DAILY;INTERVAL=3','2026-10-01T02:00:00Z','2026-10-01','2026-10-11',['2026-10-01','2026-10-04','2026-10-07','2026-10-10']],
  ['FREQ=WEEKLY;BYDAY=MO,WE,FR','2026-10-05T22:00:00Z','2026-10-01','2026-10-19',['2026-10-05','2026-10-07','2026-10-09','2026-10-12','2026-10-14','2026-10-16']],
  ['FREQ=WEEKLY;INTERVAL=2;BYDAY=SA,SU','2026-10-04T01:00:00Z','2026-09-28','2026-11-02',['2026-10-04','2026-10-17','2026-10-18','2026-10-31','2026-11-01']],
])('counts intervals from the anchor day or ISO week: %s',(rule,anchor,from,to,dates)=>{
  expect(series(rule,anchor,30).occurrences(d(from),d(to)).map(o=>o.start.toISOString().slice(0,10))).toEqual(dates);
});
it('cross-midnight windows are half-open and counted on both days',()=>{
  const s=series('FREQ=DAILY','2026-10-01T23:30:00Z',60);
  const window={start:d('2026-10-02T23:30:00Z'),end:d('2026-10-03T00:30:00Z')};
  expect(s.occurrences(d('2026-10-03'),d('2026-10-03T00:10:00Z'))).toEqual([window]);
  expect(s.current(d('2026-10-03T00:29:59Z'))?.start).toEqual(window.start);expect(s.current(window.end)).toBeNull();
  for(const date of ['2026-10-02','2026-10-03']) expect(seconds_on([{...window,component_ids:[]}],'c',date,d('2026-10-04T12:00:00Z'))).toBe(1800);
});
it('current is inclusive at start, next strictly follows now, horizon is exclusive',()=>{
  const s=series('FREQ=DAILY','2026-09-01T02:00:00Z',45);
  expect(s.current(d('2026-10-01T01:59:59Z'))).toBeNull();expect(s.next_after(d('2026-10-01T01:59:59Z'),UPCOMING_HORIZON)?.start).toEqual(d('2026-10-01T02:00:00Z'));
  expect(s.current(d('2026-10-01T02:00:00Z'))?.start).toEqual(d('2026-10-01T02:00:00Z'));expect(s.next_after(d('2026-10-01T02:00:00Z'),UPCOMING_HORIZON)?.start).toEqual(d('2026-10-02T02:00:00Z'));
  const fortnight=series('FREQ=WEEKLY;INTERVAL=2;BYDAY=SU','2026-10-04T03:30:00Z',30);
  expect(fortnight.next_after(d('2026-10-04T04:00:00Z'),UPCOMING_HORIZON)).toBeNull();expect(fortnight.next_after(d('2026-10-11T03:30:01Z'),UPCOMING_HORIZON)?.start).toEqual(d('2026-10-18T03:30:00Z'));
});
it('public recurring windows show current and next; one-offs retain operator status',()=>{
  const start=d('2026-09-01T02:00:00Z'),end=new Date(+start+45*60000),now=d('2026-10-01T02:10:00Z');
  const windows=public_windows('FREQ=DAILY','scheduled',start,end,now);expect(windows).toHaveLength(2);
  expect(windows.map(w=>[w.status,w.start])).toEqual([['in_progress',d('2026-10-01T02:00:00Z')],['scheduled',d('2026-10-02T02:00:00Z')]]);
  expect(windows[0].recurrence).toBe('Daily at 02:00 UTC for 45 min');expect(public_windows('FREQ=DAILY','completed',start,end,now)).toEqual([]);
  for(const status of ['scheduled','completed']) expect(public_windows(null,status,start,end,now)).toEqual([]);
  for(const status of ['in_progress','verifying']) expect(public_windows(null,status,start,end,now)[0].status).toBe(status);
  expect(()=>public_windows('FREQ=MONTHLY','scheduled',start,end,now)).toThrow();
});
it('only recorded history and current occurrences happened; one-off overruns count to now',()=>{
  const start=d('2026-10-01T02:00:00Z'),end=d('2026-10-01T02:45:00Z'),now=d('2026-10-01T02:20:00Z'),anchor=d('2026-09-01T02:00:00Z'),anchorEnd=new Date(+anchor+45*60000);
  expect(happened('FREQ=DAILY','scheduled',anchor,anchorEnd,now)).toEqual([start,now]);expect(happened(null,'in_progress',start,end,now)).toEqual([start,now]);
  expect(happened(null,'scheduled',start,end,now)).toBeNull();expect(happened('FREQ=DAILY','scheduled',anchor,anchorEnd,d('2026-10-01T03:00:00Z'))).toBeNull();
  expect(happened(null,'completed',start,end,d('2026-10-02'))).toEqual([start,end]);
  for(const status of ['in_progress','verifying']) expect(happened(null,status,start,end,d('2026-10-01T03:30:00Z'))).toEqual([start,d('2026-10-01T03:30:00Z')]);
});
it('maintenance seconds union overlapping spans, scope by component and clip to now',()=>{
  const w=(a:string,b:string,ids:string[])=>({start:d(`2026-10-01T${a}:00Z`),end:d(`2026-10-01T${b}:00Z`),component_ids:ids});
  const windows=[w('02:00','02:45',['a']),w('02:30','03:00',[]),w('04:00','05:00',['b'])];
  expect(seconds_on(windows,'a','2026-10-01',d('2026-10-02'))).toBe(3600);expect(seconds_on(windows,'b','2026-10-01',d('2026-10-02'))).toBe(5400);
  expect(seconds_on(windows,'a','2026-10-01',d('2026-10-01T02:40:00Z'))).toBe(2400);expect(seconds_on(windows,'a','2026-10-02',d('2026-10-02'))).toBe(0);
});
it('describes schedules as Rust does and caps searches at 400 days',()=>{
  expect(series('FREQ=WEEKLY;BYDAY=SU','2026-10-04T03:30:00Z',30).describe()).toBe('Weekly on Sun at 03:30 UTC for 30 min');
  expect(series('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE','2026-10-05T22:00:00Z',90).describe()).toBe('Every 2 weeks on Mon, Wed at 22:00 UTC for 1 h 30 min');
  expect(series('FREQ=DAILY;INTERVAL=2','2026-10-05T22:00:00Z',120).describe()).toBe('Every 2 days at 22:00 UTC for 2 h');
  const s=series('FREQ=DAILY','2026-01-01',60);expect(s.occurrences(d('2026-01-01'),new Date(+d('2026-01-01')+500*DAY_MS))).toHaveLength(400);
});
