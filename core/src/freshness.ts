import type { Queryable } from './db.ts';
export const Freshness = {Current:'current',Stale:'stale',Unknown:'unknown'} as const;
export type Freshness = typeof Freshness[keyof typeof Freshness];
export interface ComponentObservation { component_id: string; latest_observed_at: Date | null; interval_seconds: number }
export interface PageFreshness {
  data_current_through: Date | null; freshness: Freshness; observations_incomplete: boolean;
  active_components: number; unobserved_components: number;
}
export function horizon_seconds(interval_seconds: number): number { return Math.max(Math.max(0,interval_seconds)*3,60); }
export function verdict(observations: ComponentObservation[],now: Date): PageFreshness {
  const active_components=observations.length,unobserved_components=observations.filter(o=>o.latest_observed_at===null).length;
  const base={active_components,unobserved_components};
  if(!active_components || unobserved_components) return {...base,data_current_through:null,freshness:'unknown',observations_incomplete:unobserved_components>0};
  const oldest=new Date(observations.reduce((oldest,o)=>Math.min(oldest,+o.latest_observed_at!),Infinity));
  const stale=observations.some(o=>Math.trunc((+now-+o.latest_observed_at!)/1000)>horizon_seconds(o.interval_seconds));
  return {...base,data_current_through:oldest,freshness:stale?'stale':'current',observations_incomplete:false};
}
export const OBSERVATIONS_SQL=`SELECT c.id AS component_id,max(l.observed_at) AS latest_observed_at,min(s.interval_seconds) AS interval_seconds
  FROM components c JOIN status_sources s ON s.component_id=c.id AND s.page_id=c.page_id AND s.enabled
  LEFT JOIN LATERAL (SELECT h.observed_at FROM component_checks_history h WHERE h.source_id=s.id ORDER BY h.observed_at DESC LIMIT 1) l ON true
  WHERE c.page_id=$1 AND NOT c.public_hidden GROUP BY c.id`;
export async function observations(db: Queryable,page_id: string): Promise<ComponentObservation[]> {
  return (await db.query<ComponentObservation>(OBSERVATIONS_SQL,[page_id])).rows.map(r=>({...r,interval_seconds:r.interval_seconds??60}));
}
export async function page_freshness(db: Queryable,page_id: string): Promise<PageFreshness> { return verdict(await observations(db,page_id),new Date()); }
