import { test, expect } from 'vitest';
import { notice } from '../src/lib/embed/notice';
import { publicDescription } from '../src/lib/server/public-description';

const now = Date.parse('2026-12-10T12:00:00Z');
const summary = { status: { indicator: 'none', description: 'Operational' }, incidents: [], scheduled_maintenances: [] };
const incident = { id: '1', name: 'Queue delays', status: 'identified', impact: 'minor' };
const windowAt = (hours: number) => ({
  id: '3', name: 'Upgrade', status: 'scheduled', scheduled_for: new Date(now + hours * 3600000).toISOString(),
});

test('healthy, resolved and distant events do not interrupt the host page', () => {
  expect(notice(summary)).toBeNull();
  expect(notice({ ...summary, incidents: [{ ...incident, status: 'resolved' }],
    scheduled_maintenances: [windowAt(25), windowAt(-1)] }, now)).toBeNull();
});
test('selects the biggest incident and counts additional active events', () => {
  expect(notice({ ...summary, incidents: [incident, { ...incident, id: '2', name: 'Payments', impact: 'critical' }],
    scheduled_maintenances: [windowAt(24)] }, now)).toMatchObject({ title: 'Payments', extra: 2 });
});
test('shows ongoing maintenance before the next scheduled window', () => {
  const active = { ...windowAt(-2), id: '4', name: 'Database', status: 'verifying' };
  expect(notice({ ...summary, scheduled_maintenances: [windowAt(1), active] }, now))
    .toMatchObject({ title: 'Database', extra: 1 });
  expect(notice({ ...summary, scheduled_maintenances: [windowAt(24)] }, now)?.detail).toBe('2026-12-11 12:00 UTC');
});
test('surfaces component degradation without an incident', () => {
  expect(notice({ ...summary, status: { indicator: 'minor', description: 'Degraded' } })?.title).toBe('Degraded');
});
test('does not display migration instructions or change ordinary descriptions', () => {
  expect(publicDescription('import: headers_omitted_requires_fidelity_review — verify manually'))
    .toBe('The imported check requires manual verification.');
  expect(publicDescription('Customer API')).toBe('Customer API');
  expect(publicDescription(null)).toBeNull();
});
