// The one place that chooses native Temporal or the polyfill (skill dates-times).
import { Temporal as Polyfill } from 'temporal-polyfill';

export const Temporal: typeof Polyfill =
  (globalThis as { Temporal?: typeof Polyfill }).Temporal ?? Polyfill;

export type InstantInput = Date | string | number | Polyfill.Instant;

function assertZone(zone: string): void {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
  } catch {
    throw new RangeError(`unknown time zone: ${zone}`);
  }
}

/** Convert a Date, epoch milliseconds, ISO instant string, or Temporal.Instant to Temporal.Instant. */
export function toInstant(value: InstantInput): Polyfill.Instant {
  if (typeof value === 'object' && value !== null && !(value instanceof Date)) {
    return value;
  }
  const ms = value instanceof Date
    ? value.getTime()
    : typeof value === 'number'
      ? value
      : Date.parse(value);
  if (!Number.isFinite(ms)) throw new RangeError('invalid date');
  return Temporal.Instant.fromEpochMilliseconds(Math.trunc(ms));
}

/** Calendar day (YYYY-MM-DD) for an instant in an explicit IANA time zone. */
export function calendarDate(value: InstantInput, zone: string): string {
  assertZone(zone);
  return toInstant(value).toZonedDateTimeISO(zone).toPlainDate().toString();
}

/** The calendar day (YYYY-MM-DD) for `now` in an explicit IANA time zone. */
export function today(zone: string, now: InstantInput = Temporal.Now.instant()): string {
  return calendarDate(now, zone);
}

/** Clock time (HH:MM, 24-hour) for an instant in an explicit IANA time zone. */
export function clockTime(value: InstantInput, zone: string): string {
  assertZone(zone);
  const t = toInstant(value).toZonedDateTimeISO(zone).toPlainTime();
  return `${String(t.hour).padStart(2, '0')}:${String(t.minute).padStart(2, '0')}`;
}

/** Calendar-day arithmetic on YYYY-MM-DD strings. */
export function addDays(date: string, days: number): string {
  return Temporal.PlainDate.from(date, { overflow: 'reject' }).add({ days }).toString();
}

/** Whole calendar days from `from` to `to` (YYYY-MM-DD). */
export function daysBetween(from: string, to: string): number {
  return Temporal.PlainDate.from(from, { overflow: 'reject' })
    .until(Temporal.PlainDate.from(to, { overflow: 'reject' })).days;
}

/** True when calendar day `a` is strictly before `b` (YYYY-MM-DD). */
export function isBefore(a: string, b: string): boolean {
  return Temporal.PlainDate.compare(a, b) < 0;
}

/** Parse a strict YYYY-MM-DD calendar day into its UTC midnight Date, or null if invalid. */
export function parseUtcDate(s: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  try {
    const plain = Temporal.PlainDate.from(s, { overflow: 'reject' });
    return new Date(plain.toZonedDateTime('UTC').toInstant().epochMilliseconds);
  } catch {
    return null;
  }
}

/** UTC midnight Date for a valid YYYY-MM-DD calendar day. */
export function utcMidnight(date: string): Date {
  const plain = Temporal.PlainDate.from(date, { overflow: 'reject' });
  return new Date(plain.toZonedDateTime('UTC').toInstant().epochMilliseconds);
}
