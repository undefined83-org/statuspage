import messages from '../../../messages/en.json';
import { z } from 'zod';

const item = z.object({ id: z.string().min(1), name: z.string(), status: z.string() });
const summary = z.object({
  status: z.object({ indicator: z.string(), description: z.string() }),
  incidents: z.array(item.extend({ impact: z.enum(['none', 'minor', 'major', 'critical']) })),
  scheduled_maintenances: z.array(item.extend({ scheduled_for: z.string() })),
});
const priority = { none: 0, minor: 1, major: 2, critical: 3 };

export function notice(payload: unknown, now = Date.now()) {
  const data = summary.parse(payload);
  const incidents = data.incidents.filter(i => i.status !== 'resolved')
    .sort((a, b) => priority[b.impact] - priority[a.impact]);
  const windows = data.scheduled_maintenances.filter(m => {
    const remaining = Date.parse(m.scheduled_for) - now;
    return ['in_progress', 'verifying'].includes(m.status) ||
      (m.status === 'scheduled' && remaining >= 0 && remaining <= 86400000);
  }).sort((a, b) => Number(a.status === 'scheduled') - Number(b.status === 'scheduled') ||
    Date.parse(a.scheduled_for) - Date.parse(b.scheduled_for));
  const incident = incidents[0];
  const maintenance = windows[0];
  const extra = Math.max(0, incidents.length + windows.length - 1);
  if (incident) return {
    key: 'incident-' + incident.id + '-' + incident.status,
    heading: messages.service_incident, title: incident.name, extra,
    detail: incident.status.replaceAll('_', ' '), tone: 'incident',
  };
  if (data.status.indicator !== 'none') return {
    key: 'status-' + data.status.indicator, heading: messages.service_status,
    title: data.status.description, extra: windows.length, detail: '', tone: 'incident',
  };
  if (!maintenance) return null;
  const scheduled = maintenance.status === 'scheduled';
  return {
    key: 'maintenance-' + maintenance.id + '-' + maintenance.scheduled_for + '-' + maintenance.status,
    heading: scheduled ? messages.scheduled_maintenance : messages.active_maintenance,
    title: maintenance.name, extra, tone: 'maintenance',
    detail: scheduled ? new Date(maintenance.scheduled_for).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '',
  };
}
