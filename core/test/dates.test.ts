import { describe, it, expect } from 'vitest';
import { Temporal as Polyfill } from 'temporal-polyfill';
import {
  Temporal,
  addDays,
  calendarDate,
  clockTime,
  daysBetween,
  isBefore,
  parseUtcDate,
  today,
  utcMidnight,
} from '../src/dates.ts';
import { date_string } from '../src/maintenance.ts';
import { historyDay } from '../src/uptime.ts';
import { parse_when } from '../src/when.ts';

describe('Temporal date helpers & timezone boundaries', () => {
  it('resolves calendar dates at 23:30 UTC across UTC, Pacific/Kiritimati, Asia/Jerusalem, and America/Los_Angeles', () => {
    const at = Temporal.Instant.from('2026-12-31T23:30:00Z');
    const asDate = new Date('2026-12-31T23:30:00Z');

    expect(today('UTC', at)).toBe('2026-12-31');
    expect(today('Pacific/Kiritimati', at)).toBe('2027-01-01');
    expect(today('Asia/Jerusalem', at)).toBe('2027-01-01');
    expect(today('America/Los_Angeles', at)).toBe('2026-12-31');

    expect(calendarDate(asDate, 'UTC')).toBe('2026-12-31');
    expect(calendarDate(asDate, 'Pacific/Kiritimati')).toBe('2027-01-01');
    expect(calendarDate(asDate, 'America/Los_Angeles')).toBe('2026-12-31');

    expect(clockTime(asDate, 'UTC')).toBe('23:30');
    expect(clockTime(asDate, 'Pacific/Kiritimati')).toBe('13:30');
    expect(clockTime(asDate, 'America/Los_Angeles')).toBe('15:30');
  });

  it('resolves early-morning UTC dates where America/Los_Angeles is still the previous year', () => {
    const at = new Date('2027-01-01T03:30:00Z');

    expect(today('UTC', at)).toBe('2027-01-01');
    expect(today('Pacific/Kiritimati', at)).toBe('2027-01-01');
    expect(today('America/Los_Angeles', at)).toBe('2026-12-31');
    expect(clockTime(at, 'America/Los_Angeles')).toBe('19:30');
  });

  it('rejects unknown time zones and invalid dates', () => {
    const at = Temporal.Instant.from('2026-12-31T23:30:00Z');
    expect(() => today('Mars/Olympus', at)).toThrow(RangeError);
    expect(() => calendarDate(at, '')).toThrow(RangeError);
    expect(() => clockTime(at, 'Not/A_Zone')).toThrow(RangeError);
    expect(() => calendarDate('not-a-date', 'UTC')).toThrow(RangeError);
  });

  it('performs calendar-day arithmetic and comparisons without millisecond day math', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2024-02-28', 1)).toBe('2024-02-29');
    expect(addDays('2026-02-28', 1)).toBe('2026-03-01');
    expect(addDays('2027-01-01', -1)).toBe('2026-12-31');
    expect(daysBetween('2026-12-09', '2027-01-08')).toBe(30);
    expect(isBefore('2026-12-31', '2027-01-01')).toBe(true);
    expect(isBefore('2027-01-01', '2027-01-01')).toBe(false);
    expect(utcMidnight('2026-10-28')).toEqual(new Date('2026-10-28T00:00:00Z'));
  });

  it('strictly validates bare YYYY-MM-DD dates in parseUtcDate and parse_when', () => {
    expect(parseUtcDate('2024-02-29')).toEqual(new Date('2024-02-29T00:00:00Z'));
    expect(parseUtcDate('2026-02-29')).toBeNull();
    expect(parseUtcDate('2026-02-30')).toBeNull();
    expect(parseUtcDate('2026-13-01')).toBeNull();
    expect(parseUtcDate('2026-1-1')).toBeNull();
    expect(parse_when('2024-02-29')).toEqual(new Date('2024-02-29T00:00:00Z'));
    expect(() => parse_when('2026-02-29')).toThrow("--expires '2026-02-29' is not RFC3339 or YYYY-MM-DD");
  });

  it('keeps date_string and historyDay independent of the host process TZ at 23:30 UTC', () => {
    const now = new Date('2026-12-31T23:30:00Z');
    expect(date_string(now)).toBe('2026-12-31');
    expect(date_string(now, 'Pacific/Kiritimati')).toBe('2027-01-01');
    expect(date_string(now, 'America/Los_Angeles')).toBe('2026-12-31');

    const current = historyDay('2026-12-31', '2026-01-01T00:00:00Z', undefined, now);
    const future = historyDay('2027-01-01', '2026-01-01T00:00:00Z', undefined, now);
    expect(current.kind).toBe('day');
    expect(future.kind).toBe('future');
  });

  it('matches temporal-polyfill behaviour identically on Node 22 and Node 26', () => {
    const instant = Polyfill.Instant.from('2026-12-31T23:30:00Z');
    for (const zone of ['UTC', 'Pacific/Kiritimati', 'America/Los_Angeles', 'Asia/Jerusalem']) {
      expect(calendarDate(new Date('2026-12-31T23:30:00Z'), zone)).toBe(
        instant.toZonedDateTimeISO(zone).toPlainDate().toString(),
      );
    }
  });
});
