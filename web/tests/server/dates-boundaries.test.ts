import { describe, it, expect } from "vitest";
import { historyDay } from "@status-page/core/uptime";
import { maintenance_window } from "../../src/lib/server/admin";
import { time_range } from "../../src/lib/server/history";
import { renderUptime } from "../../src/lib/server/uptime-render";
import type { HistoryComponent, HistoryData, UptimeState } from "../../src/lib/server/uptime";

describe("server date rendering at timezone boundaries", () => {
  it("formats same-day vs cross-day history ranges across UTC, America/Los_Angeles, and Pacific/Kiritimati", () => {
    const start = new Date("2026-12-31T23:30:00Z");
    const end = new Date("2027-01-01T00:30:00Z");

    expect(time_range(start, end)).toBe("Dec 31, 23:30 UTC – Jan 1, 00:30 UTC");
    expect(time_range(start, end, "America/Los_Angeles")).toBe(
      "Dec 31, 15:30 – 16:30 America/Los_Angeles",
    );
    expect(time_range(start, end, "Pacific/Kiritimati")).toBe(
      "Jan 1, 13:30 – 14:30 Pacific/Kiritimati",
    );

    const kiritimatiStart = new Date("2026-12-31T09:30:00Z");
    const kiritimatiEnd = new Date("2026-12-31T10:30:00Z");
    expect(time_range(kiritimatiStart, kiritimatiEnd)).toBe("Dec 31, 09:30 – 10:30 UTC");
    expect(time_range(kiritimatiStart, kiritimatiEnd, "Pacific/Kiritimati")).toBe(
      "Dec 31, 23:30 Pacific/Kiritimati – Jan 1, 00:30 Pacific/Kiritimati",
    );
  });

  it("renders uptime header and current-year label using explicit UTC at 23:30 UTC regardless of host TZ", () => {
    const now = new Date("2026-12-31T23:30:00Z");
    const comp: HistoryComponent = {
      id: "comp-1",
      name: "API",
      since: "2026-12-01T00:00:00Z",
      group: "ungrouped",
    };
    const decDays = Array.from({ length: 31 }, (_, i) => {
      const d = `2026-12-${String(i + 1).padStart(2, "0")}`;
      return historyDay(d, comp.since, undefined, now);
    });
    const data: HistoryData = {
      comps: [comp],
      groups: [{ key: "ungrouped", name: "Services", comps: [comp] }],
      byId: new Map([[comp.id, comp]]),
      months: ["2026-12"],
      years: ["2026"],
      earliest: "2026-12",
      month: () => decDays,
      yearDays: () => decDays,
      day: (_id, d) => decDays.find((x) => x.date === d) ?? decDays[0],
    };
    const state: UptimeState = {
      filter: "all",
      target: 99.9,
      year: "2026",
      month: "2026-12",
      focus: comp.id,
      sel: { id: comp.id, date: "2026-12-31" },
    };

    const html = renderUptime(data, state, now, "", []);
    expect(html).toContain("through Dec 31, 2026, 23:30 UTC");
    expect(html).toContain("2026 <small>so far</small>");
  });

  it("rejects invalid RFC3339 calendar dates and out-of-range times in maintenance_window", () => {
    for (const [start, end] of [
      ["2026-02-31T02:00:00Z", "2026-02-31T03:00:00Z"],
      ["2026-02-29T02:00:00Z", "2026-02-29T03:00:00Z"],
      ["2026-04-31T02:00:00Z", "2026-04-31T03:00:00Z"],
      ["2026-01-01T24:00:00Z", "2026-01-02T01:00:00Z"],
      ["2026-01-01T10:00:60Z", "2026-01-01T11:00:00Z"],
    ]) {
      expect(() =>
        maintenance_window("Upkeep", start, end, "scheduled"),
      ).toThrow("must be RFC3339");
    }
    const [a, b] = maintenance_window(
      "Leap upkeep",
      "2024-02-29t02:00:00.5+02:00",
      "2024-02-29T03:00:00z",
      "scheduled",
    );
    expect(a.toISOString()).toBe("2024-02-29T00:00:00.500Z");
    expect(b.toISOString()).toBe("2024-02-29T03:00:00.000Z");
  });
});
