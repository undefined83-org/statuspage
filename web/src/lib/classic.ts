import type { DayStatusKey, GroupView } from './contract/contract';

const rank: Record<DayStatusKey, number> = {
  operational: 0, unknown: 1, degraded: 2, partial_outage: 3, major_outage: 4,
};

// Group days follow the worst component for that UTC date. An unobserved
// component can't turn a known outage green or make a whole group look healthy.
export function historyDays(group: GroupView) {
  const byDay = new Map<string, { status: DayStatusKey; count: number }>();
  for (const component of group.components) {
    for (const day of component.days) {
      const value = day.measured ? day.status : 'unknown';
      const before = byDay.get(day.date);
      byDay.set(day.date, {
        count: (before?.count ?? 0) + 1,
        status: before && rank[before.status] > rank[value] ? before.status : value,
      });
    }
  }
  return [...byDay].sort(([a], [b]) => a.localeCompare(b)).slice(-90).map(([date, entry]) => ({
    date, status: entry.count < group.components.length && entry.status === 'operational' ? 'unknown' as const : entry.status,
  }));
}

export function classicHome(mode: string, url?: URL) {
  return mode === 'classic' && url?.searchParams.get('view') !== 'custom';
}
