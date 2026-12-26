import type { DayView } from './contract/contract';

const LABEL: Record<DayView['status'], string> = {
  operational: 'Operational',
  degraded: 'Degraded Performance',
  partial_outage: 'Partial Outage',
  major_outage: 'Major Outage',
  unknown: 'No data',
};

function duration(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/**
 * The tooltip for one day's bar. Built from the server's series only — the
 * day's status is the server's verdict and is never re-derived here.
 *
 * An unmeasured day says "No data" and nothing else: no percentage, no
 * "operational", nothing a reader could take for uptime. A partly measured day
 * says how much of it was measured, because that is why it is not green.
 */
export function dayTitle(day: DayView): string {
  return baseTitle(day) + maintenanceNote(day);
}

/**
 * Maintenance that happened that day (status-page#25), as context AFTER the
 * verdict. It never replaces the status: a day nobody measured still says "No
 * data", maintenance or not.
 */
function maintenanceNote(day: DayView): string {
  return day.maintenance_seconds > 0 ? ` · Maintenance ${duration(day.maintenance_seconds)}` : '';
}

function baseTitle(day: DayView): string {
  if (day.measured === null) {
    return `${day.date} · No data — nothing was observed this day`;
  }
  const covered = `${duration(day.measured.observed_seconds)} of ${duration(day.span_seconds)} observed`;
  const checks = `${day.measured.checks} check${day.measured.checks === 1 ? '' : 's'}`;
  if (day.status === 'unknown') {
    return `${day.date} · Not enough data — ${covered}, ${checks}`;
  }
  return `${day.date} · ${LABEL[day.status]} — ${covered}, ${checks}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const COLOR: Record<DayView['status'], string> = {
  operational: 'var(--color-success)',
  degraded: 'var(--color-warning)',
  partial_outage: 'var(--status-partial)',
  major_outage: 'var(--color-danger)',
  unknown: 'var(--color-text-subtle)',
};

/**
 * The design's bar tooltip: the date, then "No downtime recorded" for a clean
 * day or the worst status recorded that day.
 * A day without enough observations says so instead of looking clean.
 */
export function dayTip(day: DayView): { date: string; color: string; text: string; maintenance: string | null } {
  const [y, m, d] = day.date.split('-').map(Number);
  const date = `${MONTHS[m - 1]} ${d}, ${y}`;
  const maintenance = day.maintenance_seconds > 0 ? `Maintenance ${duration(day.maintenance_seconds)}` : null;
  let text: string;
  if (day.measured === null) text = 'No data recorded';
  else if (day.status === 'unknown') text = 'Not enough data';
  else if (day.status === 'operational') text = 'No downtime recorded';
  else text = `${LABEL[day.status]} recorded`;
  return { date, color: COLOR[day.status], text, maintenance };
}
