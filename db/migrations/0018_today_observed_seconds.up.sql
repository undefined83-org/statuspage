-- status-page#38: today's coverage counts only observed time that has passed.
-- REVERSIBLE: the down migration drops the function; no table changes.
--
-- The stored observed_seconds is the union of vouched spans clipped to the whole
-- UTC day, so for today it includes horizon time still ahead of now. Read just
-- after midnight, that future part filled the elapsed span and the day read
-- operational though the minutes before the first observation were never
-- observed. Readers replace today's stored value with this function, the same
-- spans as the 0012 counts (in-day observations plus each source's carry-in)
-- clipped to [day start, least(day end, p_until)). Spans of observations at or
-- after p_until are empty, so imported future rows add nothing. Bounded like
-- status_page_day_durations: one component-day plus one indexed carry-in per
-- source, and only for today's row.
CREATE FUNCTION status_page_day_observed_seconds(p_component uuid, p_day date,
  p_until timestamptz)
RETURNS integer LANGUAGE sql STABLE AS $$
WITH bounds AS (
  SELECT p_day::timestamp AT TIME ZONE 'UTC' AS d0,
    least((p_day+1)::timestamp AT TIME ZONE 'UTC',p_until) AS d1
), ends AS (
  SELECT h.observed_at AS t,h.observed_at+status_page_observation_horizon(
      status_page_observation_interval(h.detail,s.interval_seconds)) AS e
  FROM bounds b, component_checks_history h
  JOIN status_sources s
    ON s.id=h.source_id AND s.component_id=h.component_id AND s.page_id=h.page_id
  WHERE h.component_id=p_component AND h.observed_at>=b.d0 AND h.observed_at<b.d1
  UNION ALL
  SELECT l.observed_at,l.observed_at+status_page_observation_horizon(
      status_page_observation_interval(l.detail,s.interval_seconds))
  FROM bounds b, status_sources s CROSS JOIN LATERAL (
    SELECT h.observed_at,h.detail FROM component_checks_history h
    WHERE h.source_id=s.id AND h.component_id=s.component_id AND h.observed_at<b.d0
    ORDER BY h.observed_at DESC LIMIT 1
  ) l WHERE s.component_id=p_component
), spans AS (
  SELECT greatest(t,d0) AS a,least(e,d1) AS z FROM ends,bounds WHERE least(e,d1)>greatest(t,d0)
), reach AS (
  SELECT a,z,max(z) OVER(ORDER BY a,z ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS before_end
  FROM spans
)
SELECT coalesce(floor(sum(greatest(extract(epoch FROM z-greatest(a,coalesce(before_end,a))),0))),0)::int
FROM reach
$$;
