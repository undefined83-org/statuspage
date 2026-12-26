// Temporary db/src/daily.rs adapter.
import type { Queryable } from "../db";
import type { DayView } from "$lib/contract/contract";
import { page_series as core_series } from "@status-page/core/daily";
export interface ComponentSeries {
  days: DayView[];
  // count(operational checks) / count(checks) over the series days, summed
  // from component_observation_days -- the rows the bars are drawn from. A
  // raw component_checks_history scan here cost ~10 s per component once the
  // table held months of checks (status-page#29).
  uptime: number | null;
}
export function uptime_of(
  points: { measured: { checks: number; operational_checks: number } | null }[],
): number | null {
  let up = 0,
    total = 0;
  for (const p of points)
    if (p.measured) {
      up += p.measured.operational_checks;
      total += p.measured.checks;
    }
  return total ? up / total : null;
}
export async function page_series(
  pool: Queryable,
  page_id: string,
  ids: string[],
  now: Date,
  days: number,
): Promise<Map<string, ComponentSeries>> {
  const points = await core_series(pool, page_id, ids, now, days);
  return new Map(
    [...points].map(([id, days]) => [
      id,
      {
        days: days.map((p) => ({
          ...p,
          measured: p.measured
            ? {
                checks: p.measured.checks,
                observed_seconds: p.measured.observed_seconds,
              }
            : null,
        })),
        uptime: uptime_of(days),
      },
    ]),
  );
}
