import { describe, expect, it } from 'vitest';
import { dayTitle } from '../src/lib/daily';
import type { DayView } from '../src/lib/contract/contract';

const day = (over: Partial<DayView>): DayView => ({
  date: '2026-09-30',
  status: 'operational',
  span_seconds: 86_400,
  measured: { checks: 1440, observed_seconds: 86_400 },
  maintenance_seconds: 0,
  ...over,
});

describe('the daily bar tooltip', () => {
  it('an unmeasured day says there is no data, and nothing that reads as uptime', () => {
    const t = dayTitle(day({ status: 'unknown', measured: null }));
    expect(t).toBe('2026-09-30 · No data — nothing was observed this day');
    expect(t).not.toMatch(/operational|%/i);
  });

  it('a partly measured day says how much was measured', () => {
    expect(dayTitle(day({ status: 'unknown', measured: { checks: 360, observed_seconds: 21_720 } })))
      .toBe('2026-09-30 · Not enough data — 6h 2m of 24h 0m observed, 360 checks');
  });

  it('a measured day carries the server verdict and its coverage', () => {
    expect(dayTitle(day({}))).toBe('2026-09-30 · Operational — 24h 0m of 24h 0m observed, 1440 checks');
    expect(dayTitle(day({ status: 'major_outage', measured: { checks: 1, observed_seconds: 180 } })))
      .toBe('2026-09-30 · Major Outage — 3m of 24h 0m observed, 1 check');
  });

  it('maintenance that happened follows the verdict and never replaces it', () => {
    expect(dayTitle(day({ maintenance_seconds: 2700 })))
      .toBe('2026-09-30 · Operational — 24h 0m of 24h 0m observed, 1440 checks · Maintenance 45m');
    // An unmeasured day is still "No data", whatever maintenance there was.
    const gap = dayTitle(day({ status: 'unknown', measured: null, maintenance_seconds: 1800 }));
    expect(gap).toBe('2026-09-30 · No data — nothing was observed this day · Maintenance 30m');
    expect(gap).not.toMatch(/operational|%/i);
    expect(dayTitle(day({}))).not.toMatch(/Maintenance/);
  });
});
