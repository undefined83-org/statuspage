import type { ForecastEvent } from './subscriptions.ts';
export function forecast(events: ForecastEvent[], ids: string[] | null, now = new Date()) {
    const selected = events.filter(e => ids === null || (ids.length > 0 && (!e.component_ids.length || e.component_ids.some(id => ids.includes(id)))));
    const weeks = Array.from({ length: 13 }, () => 0);
    for (const e of selected) {
        const index = Math.max(0, Math.min(12, 12 - Math.floor((now.getTime() - Date.parse(e.at)) / 604800000)));
        weeks[index]++;
    }
    return { total: selected.length, monthly: Math.round(selected.length / 3 * 10) / 10, weeks, incidents: new Set(selected.filter(e => e.kind.startsWith('incident_')).map(e => e.event_id)).size };
}
