-- status-page#38 accuracy without the read-time recompute that status-page#40
-- removed. REVERSIBLE: the down restores the exact 0016 wrapper and drops the
-- column, which is derived from component_checks_history like the rest of the
-- rollup.
--
-- observed_seconds is the union of vouched spans clipped to the whole UTC day,
-- so today's value includes horizon time still ahead of now. vouched_until is
-- the end of the furthest span (the same spans as the 0012 counts), written
-- with the rest of the row. When every span starts at or before now, each span
-- that reaches past now contains now, so the vouched time ahead of now is
-- exactly [now, vouched_until) and readers subtract it. A day holding rows
-- after now (last_observed_at > now, e.g. imported ahead of time) can have a
-- gap after now; readers use the exact 0018 function for that row only.
ALTER TABLE component_observation_days ADD COLUMN vouched_until timestamptz;

CREATE FUNCTION status_page_day_vouched_until(p_component uuid, p_day date)
RETURNS timestamptz LANGUAGE sql STABLE AS $$
WITH bounds AS (
  SELECT p_day::timestamp AT TIME ZONE 'UTC' AS d0,
    (p_day+1)::timestamp AT TIME ZONE 'UTC' AS d1
), ends AS (
  SELECT h.observed_at+status_page_observation_horizon(
      status_page_observation_interval(h.detail,s.interval_seconds)) AS e
  FROM bounds b, component_checks_history h
  JOIN status_sources s
    ON s.id=h.source_id AND s.component_id=h.component_id AND s.page_id=h.page_id
  WHERE h.component_id=p_component AND h.observed_at>=b.d0 AND h.observed_at<b.d1
  UNION ALL
  SELECT l.observed_at+status_page_observation_horizon(
      status_page_observation_interval(l.detail,s.interval_seconds))
  FROM bounds b, status_sources s CROSS JOIN LATERAL (
    SELECT h.observed_at,h.detail FROM component_checks_history h
    WHERE h.source_id=s.id AND h.component_id=s.component_id AND h.observed_at<b.d0
    ORDER BY h.observed_at DESC LIMIT 1
  ) l WHERE s.component_id=p_component
)
SELECT least(max(e),(SELECT d1 FROM bounds)) FROM ends,bounds WHERE e>bounds.d0
$$;

CREATE OR REPLACE FUNCTION status_page_rebuild_observation_day(p_component uuid,p_day date)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM status_page_rebuild_observation_day_counts(p_component,p_day);
  UPDATE component_observation_days d SET major_seconds=t.major_seconds,
    partial_seconds=t.partial_seconds,degraded_seconds=t.degraded_seconds,
    vouched_until=status_page_day_vouched_until(p_component,p_day)
  FROM status_page_day_durations(p_component,p_day) t
  WHERE d.component_id=p_component AND d.day=p_day;
END
$$;

-- Only today's rows can reach past now. Rebuild them whole, so observed_seconds
-- and vouched_until come from the same spans and horizons. NULL on older rows
-- means nothing to subtract, which is correct for a finished day.
SELECT status_page_rebuild_observation_day(component_id,day)
FROM component_observation_days
WHERE day>=(now() AT TIME ZONE 'UTC')::date;
