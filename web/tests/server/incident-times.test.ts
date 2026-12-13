import { describe, it, expect } from "vitest";
import {
  normalize_time,
  validate_times,
  merge_times,
} from "../../src/lib/server/incident-times";
import { fmt_duration } from "../../src/lib/server/contract";
const now = "2026-11-11T12:00:00.123456Z";
const start = "2026-11-11T09:47:00.123456Z";
const end = "2026-11-11T09:58:00.654321Z";
describe("incident observed instants", () => {
  it("canonicalizes UTC, 0–6 fractional digits without rounding microseconds", () => {
    for (let n = 0; n <= 6; n++) {
      const fraction = "123456".slice(0, n);
      for (const zone of ["Z", "+00:00"]) {
        const value =
          "2026-11-11T09:47:00" + (fraction ? "." + fraction : "") + zone;
        expect(normalize_time(value)).toBe(
          "2026-11-11T09:47:00." + fraction.padEnd(6, "0") + "Z",
        );
      }
    }
    expect(normalize_time("2024-02-29T00:00:00Z")).toBe(
      "2024-02-29T00:00:00.000000Z",
    );
  });
  it.each([
    null,
    42,
    "",
    "2026-11-11",
    "2026-11-11 09:47:00Z",
    "2026-11-11T09:47:00z",
    "2026-11-11T09:47:00+03:00",
    "2026-11-11T09:47:00-00:00",
    "2026-11-11T09:47:00.1234567Z",
    "2026-11-11T09:47:00.Z",
    "2026-02-29T09:47:00Z",
    "2026-02-30T09:47:00Z",
    "2026-13-01T00:00:00Z",
    "2026-11-11T24:00:00Z",
    "2026-11-11T09:60:00Z",
    "2026-11-11T09:47:60Z",
    "0000-01-01T00:00:00Z",
  ])("rejects invalid exact time %s", (value) => {
    expect(() => normalize_time(value)).toThrow();
  });
  it("applies inclusive age/future boundaries to microseconds", () => {
    for (const at of [now, "2026-10-12T12:00:00.123456Z"])
      expect(() =>
        validate_times(
          {
            status: "resolved",
            started_at: at,
            resolved_at: at,
            observed_window: { started_after: at, resolved_before: at },
          },
          now,
        ),
      ).not.toThrow();
    for (const at of [
      "2026-11-11T12:00:00.123457Z",
      "2026-10-12T12:00:00.123455Z",
    ]) {
      for (const field of ["started_at", "resolved_at"])
        expect(() =>
          validate_times({ status: "resolved", [field]: at }, now),
        ).toThrow();
      expect(() =>
        validate_times(
          { status: "resolved", observed_window: { started_after: at } },
          now,
        ),
      ).toThrow();
    }
  });
  it("defaults only ordinary creates and preserves unknown bounds on updates", () => {
    expect(merge_times({ status: "resolved" }, null, now)).toEqual({
      started_at: now,
      resolved_at: now,
      observed_window: null,
    });
    const unknownStart = { started_at: null, resolved_at: end, observed_window: null };
    expect(
      merge_times({ status: "resolved", resolved_at: end }, null, now),
    ).toEqual(unknownStart);
    expect(
      merge_times({ status: "resolved", started_at: start }, null, now),
    ).toEqual({ started_at: start, resolved_at: null, observed_window: null });
    expect(
      merge_times(
        { status: "resolved" },
        { ...unknownStart, status: "resolved" },
        now,
      ),
    ).toEqual(unknownStart);
    expect(
      merge_times(
        { status: "resolved" },
        { started_at: start, resolved_at: null, observed_window: null, status: "resolved" },
        now,
      ),
    ).toEqual({ started_at: start, resolved_at: null, observed_window: null });
  });
  it("merges retained times, requires resolved status and rejects reversed effective windows", () => {
    const retained = {
      status: "resolved",
      started_at: start,
      resolved_at: end,
      observed_window: null,
    };
    expect(
      merge_times({ status: "resolved", started_at: start }, retained, now),
    ).toEqual({ started_at: start, resolved_at: end, observed_window: null });
    expect(() =>
      merge_times({ status: "resolved", started_at: now }, retained, now),
    ).toThrow();
    expect(() =>
      merge_times(
        { status: "resolved", resolved_at: "2026-11-11T09:47:00.123455Z" },
        retained,
        now,
      ),
    ).toThrow();
    expect(() =>
      merge_times({ status: "monitoring", resolved_at: end }, retained, now),
    ).toThrow();
    expect(merge_times({ status: "monitoring" }, retained, now)).toEqual({
      started_at: start,
      resolved_at: null,
      observed_window: null,
    });
    expect(
      merge_times(
        { status: "resolved" },
        { ...retained, status: "monitoring", resolved_at: null },
        now,
      ),
    ).toEqual({ started_at: start, resolved_at: now, observed_window: null });
  });
  it("clears retained resolution bounds on reopen and keeps ordinary resolve defaults", () => {
    const resolved = {
      status: "resolved",
      started_at: null,
      resolved_at: null,
      observed_window: { started_after: start, resolved_before: end },
    };
    expect(
      merge_times({ status: "investigating" }, resolved, now),
    ).toEqual({
      started_at: null,
      resolved_at: null,
      observed_window: { started_after: start },
    });
    expect(() =>
      merge_times(
        { status: "investigating", observed_window: { resolved_before: end } },
        resolved,
        now,
      ),
    ).toThrow();
    const open = {
      status: "investigating",
      started_at: null,
      resolved_at: null,
      observed_window: { started_after: start },
    };
    expect(merge_times({ status: "resolved" }, open, now).resolved_at).toBe(now);
  });
  it("renders positive subminute intervals and missing/equal endpoints honestly", () => {
    expect(fmt_duration(start, end)).toBe("11m");
    expect(fmt_duration(start, start)).toBe("duration unknown");
    expect(fmt_duration(start, "2026-11-11T09:47:00.123457Z")).toBe("<1m");
    expect(fmt_duration(null, end)).toBe("duration unknown");
    expect(fmt_duration(start, null)).toBe("duration unknown");
    expect(fmt_duration(start, "2026-11-11T09:47:01Z")).toBe("<1m");
  });
});
