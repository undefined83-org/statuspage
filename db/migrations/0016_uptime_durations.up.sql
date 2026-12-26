-- Duration rollup for the public year lens. Reversible without touching observations.
ALTER TABLE component_observation_days
  ADD COLUMN major_seconds integer NOT NULL DEFAULT 0,
  ADD COLUMN partial_seconds integer NOT NULL DEFAULT 0,
  ADD COLUMN degraded_seconds integer NOT NULL DEFAULT 0;

-- Bounded to one component/day, plus one indexed carry-in per source.
-- A source's new sample supersedes its previous status. Between samples its
-- status lasts at most the existing freshness horizon, including import cadence.
-- Sweep interval endpoints to use the worst active status across sources once.
CREATE FUNCTION status_page_day_durations(p_component uuid, p_day date,
  p_until timestamptz DEFAULT NULL)
RETURNS TABLE(major_seconds integer, partial_seconds integer, degraded_seconds integer)
LANGUAGE sql STABLE AS $$
WITH bounds AS (
  SELECT p_day::timestamp AT TIME ZONE 'UTC' AS d0,
    least((p_day+1)::timestamp AT TIME ZONE 'UTC',coalesce(p_until,'infinity')) AS d1
), day_samples AS MATERIALIZED (
  -- Do not let a source join turn this range into a bitmap of its whole archive.
  SELECT h.source_id,h.observed_at,h.status,h.detail FROM bounds b,component_checks_history h
  WHERE h.component_id=p_component AND h.observed_at>=b.d0 AND h.observed_at<b.d1
), samples AS (
  SELECT h.source_id,h.observed_at,h.status,h.detail,s.interval_seconds
  FROM day_samples h JOIN status_sources s ON s.id=h.source_id AND s.component_id=p_component
  UNION ALL
  SELECT s.id,h.observed_at,h.status,h.detail,s.interval_seconds
  FROM bounds b, status_sources s CROSS JOIN LATERAL (
    SELECT observed_at,status,detail FROM component_checks_history h
    WHERE h.source_id=s.id AND h.observed_at<b.d0
    ORDER BY observed_at DESC LIMIT 1
  ) h WHERE s.component_id=p_component
), ordered AS (
  SELECT *,lead(observed_at) OVER(PARTITION BY source_id ORDER BY observed_at,status) AS next_at
  FROM samples
), spans AS (
  SELECT greatest(observed_at,d0) AS a,
    least(d1,coalesce(next_at,d1),observed_at+status_page_observation_horizon(
      status_page_observation_interval(detail,interval_seconds))) AS z,status
  FROM ordered,bounds
), events AS (
  SELECT a AS t,status,1 AS delta FROM spans WHERE z>a
  UNION ALL SELECT z,status,-1 FROM spans WHERE z>a
), deltas AS (
  SELECT t,sum(delta) FILTER(WHERE status='major_outage') AS major,
    sum(delta) FILTER(WHERE status='partial_outage') AS partial,
    sum(delta) FILTER(WHERE status='degraded') AS degraded
  FROM events GROUP BY t
), active AS (
  SELECT t,lead(t) OVER(ORDER BY t) AS z,
    sum(coalesce(major,0)) OVER(ORDER BY t) AS major,
    sum(coalesce(partial,0)) OVER(ORDER BY t) AS partial,
    sum(coalesce(degraded,0)) OVER(ORDER BY t) AS degraded
  FROM deltas
)
SELECT coalesce(sum(extract(epoch FROM z-t)) FILTER(WHERE major>0),0)::int,
  coalesce(sum(extract(epoch FROM z-t)) FILTER(WHERE major=0 AND partial>0),0)::int,
  coalesce(sum(extract(epoch FROM z-t)) FILTER(WHERE major=0 AND partial=0 AND degraded>0),0)::int
FROM active
$$;

ALTER FUNCTION status_page_rebuild_observation_day(uuid,date)
  RENAME TO status_page_rebuild_observation_day_counts;
CREATE FUNCTION status_page_rebuild_observation_day(p_component uuid,p_day date)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM status_page_rebuild_observation_day_counts(p_component,p_day);
  UPDATE component_observation_days d SET major_seconds=t.major_seconds,
    partial_seconds=t.partial_seconds,degraded_seconds=t.degraded_seconds
  FROM status_page_day_durations(p_component,p_day) t
  WHERE d.component_id=p_component AND d.day=p_day;
END
$$;

-- One-time backfill visits only existing daily keys. Public reads never execute it.
UPDATE component_observation_days d SET major_seconds=t.major_seconds,
  partial_seconds=t.partial_seconds,degraded_seconds=t.degraded_seconds
FROM (SELECT r.component_id,r.day,t.* FROM component_observation_days r
  CROSS JOIN LATERAL status_page_day_durations(r.component_id,r.day) t) t
WHERE d.component_id=t.component_id AND d.day=t.day;

-- Day callouts include ongoing incidents and use the start date shown by the grid.
CREATE INDEX incidents_uptime_page_start_idx ON incidents(page_id,started_at)
  WHERE withdrawn_at IS NULL;
