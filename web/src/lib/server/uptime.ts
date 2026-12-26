import { addDays, calendarDate, utcMidnight } from '@status-page/core/dates';
import { UPTIME_DAYS } from '@status-page/core/uptime-queries';
export { UPTIME_DAYS } from '@status-page/core/uptime-queries';
import { error } from '@sveltejs/kit';
import type { Queryable } from './db';
import { PUBLIC_COMPONENT } from './contract';
import { HISTORY_DAY_INCIDENTS, history_entries_sql } from './history';
import { seconds_on, type Window } from '@status-page/core/maintenance';
import { addM, daysIn, diffM, historyDay, type DurationRollup, type HistoryDay } from '@status-page/core/uptime';
import { renderUptime } from './uptime-render';
export interface HistoryComponent {id:string;name:string;since:string;group:string}
export interface HistoryGroup {key:string;name:string;comps:HistoryComponent[]}
export interface HistoryData {
  comps:HistoryComponent[];groups:HistoryGroup[];byId:Map<string,HistoryComponent>;
  months:string[];years:string[];earliest:string;
  month:(id:string,ym:string)=>HistoryDay[];yearDays:(id:string,y:string)=>HistoryDay[];day:(id:string,d:string)=>HistoryDay;
}
export interface UptimeState {filter:string;target:number;year:string;month:string;focus:string;sel:{id:string;date:string}|null}
export const UPTIME_COMPONENTS=`SELECT c.id,c.name,coalesce(g.id::text,'ungrouped') AS "group",coalesce(g.name,'Services') AS group_name,
  first.first_observed_at AS since FROM components c
  LEFT JOIN component_groups g ON g.id=c.group_id AND g.page_id=c.page_id
  LEFT JOIN LATERAL (SELECT first_observed_at FROM component_observation_days d
    WHERE d.component_id=c.id AND d.page_id=c.page_id ORDER BY day LIMIT 1) first ON true
  WHERE c.page_id=$1 AND ${PUBLIC_COMPONENT('c')}
  ORDER BY coalesce(g.position,2147483647),g.id,c.position,c.name,c.id`;
export async function uptime_view(db:Queryable,page:string,params=new URLSearchParams(),now=new Date(),base='') {
  const today = calendarDate(now, 'UTC');
  const current = today.slice(0, 7);
  const rows=(await db.query(UPTIME_COMPONENTS,[page])).rows;
  const comps:HistoryComponent[]=rows.map(c=>({id:c.id,name:c.name,group:c.group,since:c.since?new Date(c.since).toISOString():now.toISOString()}));
  const groups:HistoryGroup[]=[];
  for(const c of comps){let g=groups.find(g=>g.key===c.group);if(!g){g={key:c.group,name:rows.find(r=>r.id===c.id)!.group_name,comps:[]};groups.push(g);}g.comps.push(c);}
  const earliest=comps.reduce((a,c)=>c.since.slice(0,7)<a?c.since.slice(0,7):a,current);
  const months:string[]=[];for(let m=earliest;diffM(m,current)>=0;m=addM(m,1))months.push(m);
  const years=[...new Set(months.map(m=>m.slice(0,4)))];
  const filter=params.get('service')||'all';
  const visible=groups.map(g=>({...g,comps:g.comps.filter(c=>filter==='all'||filter===c.id||filter==='g:'+g.key)})).filter(g=>g.comps.length);
  if(comps.length&&!visible.length)error(404,'Service not found');
  const requestedYear=params.get('year')||(months.includes(params.get('month')||'')?params.get('month')!.slice(0,4):'');
  const year=years.includes(requestedYear)?requestedYear:today.slice(0,4);
  let month=params.get('month')||'';
  if(!months.includes(month)||month.slice(0,4)!==year)month=months.filter(m=>m.startsWith(year)).at(-1)!;
  const ids=visible.flatMap(g=>g.comps.map(c=>c.id));
  const focus=params.get('selected')||ids[0]||'';
  if(focus&&!ids.includes(focus))error(404,'Service not found');
  const target=[99.5,99.9,99.95,99.99].includes(Number(params.get('target')))?Number(params.get('target')):99.9;
  const selectedDay=params.get('day');
  if(selectedDay&&(!/^\d{4}-\d{2}-\d{2}$/.test(selectedDay)||!selectedDay.startsWith(month)||+selectedDay.slice(8)>daysIn(month)||+selectedDay.slice(8)<1||selectedDay>today))error(400,'Invalid day');
  const recorded = selectedDay
    ? (await db.query(history_entries_sql(true), [
        page, utcMidnight(selectedDay), utcMidnight(addDays(selectedDay, 1)), now, focus,
      ])).rows
    : [];
  const windows:Window[]=recorded.filter(e=>e.kind==='maintenance').map(e=>({start:new Date(e.start),end:new Date(e.finish),component_ids:[focus]}));
  const rollups:DurationRollup[]=ids.length?(await db.query(UPTIME_DAYS,[page,ids,earliest+'-01',today,now])).rows:[];
  const byId=new Map(comps.map(c=>[c.id,c])),byDay=new Map(rollups.map(r=>[r.component_id+'|'+r.day,r]));
  const cache=new Map<string,HistoryDay[]>();
  const day=(id:string,d:string)=>{const point=historyDay(d,byId.get(id)!.since,byDay.get(id+'|'+d),now);if(d===selectedDay)point.min.maint=seconds_on(windows,id,d,now)/60;return point;};
  const monthDays=(id:string,ym:string)=>{const key=id+'|'+ym;let a=cache.get(key);if(!a){a=Array.from({length:daysIn(ym)},(_,i)=>day(id,ym+'-'+String(i+1).padStart(2,'0')));cache.set(key,a);}return a;};
  const D:HistoryData={comps,groups,byId,earliest,months,years,day,month:monthDays,yearDays:(id,y)=>months.filter(m=>m.startsWith(y)).flatMap(m=>monthDays(id,m))};
  const st:UptimeState={filter,target,year,month,focus,sel:selectedDay?{id:focus,date:selectedDay}:null};
  const entries=selectedDay?(await db.query(HISTORY_DAY_INCIDENTS,[page,selectedDay,focus])).rows:[];
  const incidents = entries.map((e) => ({
    id: e.id,
    date: calendarDate(e.started_at, 'UTC'),
    title: e.title,
    component_ids: [focus],
  }));
  return {html:renderUptime(D,st,now,base,incidents),year,month,target,filter,focus};
}
