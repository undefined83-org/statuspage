import { HttpError } from "./http";
const invalid = (message: string): never => {
  throw new HttpError(400, message, "invalid_incident_observed_window");
};
// Canonical UTC text sorts at microsecond precision; Date is used only to
// validate the calendar, never to round a stored value or request digest.
export function normalize_time(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(
      value,
    )
  )
    return invalid(
      "Times must be ISO-8601 UTC with at most six fractional digits",
    );
  const ms = Date.parse(value);
  if (
    !Number.isFinite(ms) ||
    value.startsWith("0000") ||
    new Date(ms).toISOString().slice(0, 19) !== value.slice(0, 19)
  )
    return invalid("Invalid calendar instant");
  const fraction = /\.(\d+)/.exec(value)?.[1] ?? "";
  return value.slice(0, 19) + "." + fraction.padEnd(6, "0") + "Z";
}
export const window_fields = [
  "started_after",
  "started_before",
  "resolved_after",
  "resolved_before",
] as const;
type ObservedWindow = Partial<Record<(typeof window_fields)[number], string>>;
type Input = {
  status: string;
  started_at?: string;
  resolved_at?: string;
  observed_window?: ObservedWindow;
};
type Times = {
  started_at: string | null;
  resolved_at: string | null;
  observed_window: ObservedWindow | null;
};
export function normalize_window(value: unknown): ObservedWindow {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return invalid("observed_window must be an object");
  const fields = value as Record<string, unknown>;
  if (
    Object.keys(fields).some(
      (key) => !window_fields.some((field) => field === key),
    )
  )
    throw new HttpError(400, "Unknown observed_window field", "invalid_request");
  const window: ObservedWindow = {};
  for (const field of window_fields) {
    if (Object.hasOwn(fields, field))
      window[field] = normalize_time(fields[field]);
  }
  return window;
}

export function read_window(
  row: Partial<Record<(typeof window_fields)[number], string | null>>,
): ObservedWindow | null {
  const window: ObservedWindow = {};
  for (const field of window_fields) {
    const value = row[field];
    if (value != null) window[field] = value;
  }
  return Object.keys(window).length ? window : null;
}

export function validate_times(input: Input, now: string) {
  // Subtract whole days without dropping the clock's microsecond remainder.
  const cutoff =
    normalize_time(
      new Date(Date.parse(now) - 30 * 86400_000).toISOString(),
    ).slice(0, 23) + now.slice(23);
  for (const at of [
    input.started_at,
    input.resolved_at,
    ...Object.values(input.observed_window ?? {}),
  ]) {
    if (at !== undefined && (at > now || at < cutoff))
      invalid(
        "Supplied times must be within the past 30 days and not in the future",
      );
  }
}

function validate_bounds(
  endpoint: string,
  after: string | undefined,
  before: string | undefined,
  exact: string | null,
) {
  if (after && before && after > before)
    invalid(`${endpoint}_after must not be after ${endpoint}_before`);
  if (exact !== null && ((after && exact < after) || (before && exact > before)))
    invalid(`Effective ${endpoint}_at must be within its observed bounds`);
}

export function merge_times(
  input: Input,
  retained: (Times & { status: string }) | null,
  now: string,
): Times {
  if (input.resolved_at !== undefined && input.status !== "resolved")
    invalid("resolved_at requires resolved status");
  const supplied = input.observed_window ?? {};
  if (
    (supplied.resolved_after || supplied.resolved_before) &&
    input.status !== "resolved"
  )
    invalid("Resolved bounds require resolved status");
  const kept: ObservedWindow = { ...retained?.observed_window };
  // Reopening clears the resolution, including its retained bounds.
  if (input.status !== "resolved") {
    delete kept.resolved_after;
    delete kept.resolved_before;
  }
  const window = { ...kept, ...supplied };
  const observed_window = read_window(window);
  const { started_after, started_before, resolved_after, resolved_before } =
    window;
  // Only this write's own observed fields suppress publication-time defaults.
  const observed =
    input.started_at !== undefined ||
    input.resolved_at !== undefined ||
    input.observed_window !== undefined;
  const started_at =
    input.started_at ??
    (retained ? retained.started_at : observed ? null : now);
  // Reopening clears the resolution. A new explicit resolved status resolves at
  // publication only for ordinary writes, without an observed representation.
  const resolved_at =
    input.status !== "resolved"
      ? null
      : (input.resolved_at ??
        (retained?.status === "resolved"
          ? retained.resolved_at
          : observed
            ? null
            : now));
  if (started_at !== null && resolved_at !== null && started_at > resolved_at)
    invalid("Effective started_at must not be after resolved_at");
  validate_bounds("started", started_after, started_before, started_at);
  validate_bounds("resolved", resolved_after, resolved_before, resolved_at);
  const earliest_start = started_at ?? started_after;
  const latest_resolution = resolved_at ?? resolved_before;
  if (earliest_start && latest_resolution && earliest_start > latest_resolution)
    invalid(
      "Earliest possible start must not be after latest possible resolution",
    );
  return { started_at, resolved_at, observed_window };
}

// Renderers use the same six-digit wire representation instead of pg's Date
// parser, which discards sub-millisecond precision.
export const utc_sql = (column: string) =>
  `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
export function instant_microseconds(value: Date | string): bigint | null {
  const ms = +new Date(value);
  if (!Number.isFinite(ms)) return null;
  if (typeof value === "string" && /(?:Z|\+00:00)$/.test(value)) {
    const fraction = /\.(\d+)/.exec(value)?.[1] ?? "";
    return (
      BigInt(Math.floor(ms / 1000)) * 1_000_000n +
      BigInt(fraction.padEnd(6, "0").slice(0, 6))
    );
  }
  return BigInt(ms) * 1000n;
}
