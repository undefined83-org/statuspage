import { expect, test } from 'vitest';
import { classicHome, historyDays } from '../src/lib/classic';
import type { ComponentView, DayStatusKey, GroupView } from '../src/lib/contract/contract';

const component = (id: string, status: DayStatusKey): ComponentView => ({
  id, name: id, desc: null, status: 'operational', status_label: 'Operational', status_color: '', uptime: null,
  days: [{ date: '2026-12-01', status, measured: status === 'unknown' ? null : { checks: 1, observed_seconds: 60 },
    span_seconds: 86400, maintenance_seconds: 0 }],
});
function group(...components: ComponentView[]): GroupView {
  return { key: 'g', group_id: null, name: 'Apps', status: 'operational', status_label: 'Operational', status_color: '', components };
}
test('an outage survives an unmeasured member and an operational member', () => {
  const days = historyDays(group(component('a', 'operational'), component('b', 'unknown'), component('c', 'major_outage')));
  expect(days).toEqual([{ date: '2026-12-01', status: 'major_outage' }]);
});
test('missing days do not count as operational', () => {
  const missing = { ...component('b', 'operational'), days: [] };
  expect(historyDays(group(component('a', 'operational'), missing))[0].status).toBe('unknown');
  expect(historyDays(group())).toEqual([]);
});

test('the independently built Classic edition opens any page by default and supports Custom', () => {
  for (const path of ['/', '/demo']) {
    const url = new URL(path, 'https://status.example');
    expect(classicHome('classic', url)).toBe(true);
    expect(classicHome('production', url)).toBe(false);
    url.searchParams.set('view','custom');
    expect(classicHome('classic', url)).toBe(false);
  }
});
