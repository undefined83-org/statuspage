import type { Queryable } from './db';
import { forecastHistory } from '@status-page/core/subscriptions';
import type { SubscriptionContext } from '$lib/subscriptions';
import { labels } from './contract';
export async function subscriptionContext(db: Queryable, pageId: string): Promise<SubscriptionContext> {
    const [components, incidents, events] = await Promise.all([
        db.query(`SELECT c.id,c.name,c.status,c.group_id,g.name AS group_name FROM components c LEFT JOIN component_groups g ON g.id=c.group_id AND g.page_id=c.page_id WHERE c.page_id=$1 AND NOT c.public_hidden ORDER BY g.position NULLS LAST,c.position,c.name`, [pageId]),
        db.query(`SELECT i.id,i.title,ARRAY(SELECT component_id FROM incident_components WHERE incident_id=i.id AND page_id=i.page_id) AS component_ids FROM incidents i WHERE i.page_id=$1 AND i.status<>'resolved' AND i.withdrawn_at IS NULL ORDER BY i.started_at DESC`, [pageId]),
        forecastHistory(db, pageId)
    ]);
    const groups: SubscriptionContext['groups'] = [];
    for (const c of components.rows) {
        let g = groups.find(g => g.id === (c.group_id ?? 'ungrouped'));
        if (!g) {
            g = { id: c.group_id ?? 'ungrouped', name: c.group_name ?? 'Services', components: [] };
            groups.push(g);
        }
        g.components.push({ id: c.id, name: c.name, status: c.status, status_label: labels[c.status as keyof typeof labels] ?? c.status });
    }
    // Hidden components' ids never reach the page (status-page#62). Incident ids
    // are submitted by the follow form, so they are only filtered; a forecast
    // event linked only to hidden components keeps an opaque marker so it still
    // counts as component-scoped, not page-wide.
    const shown = new Set<string>(components.rows.map(c => c.id));
    const kept = (ids: string[]) => ids.filter(id => shown.has(id));
    return {
        groups,
        incidents: incidents.rows.map(i => ({ ...i, component_ids: kept(i.component_ids) })) as SubscriptionContext['incidents'],
        events: events.map(e => ({ ...e, component_ids: e.component_ids.length && !kept(e.component_ids).length ? ['hidden'] : kept(e.component_ids) })),
    };
}
