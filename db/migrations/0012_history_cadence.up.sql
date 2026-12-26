-- Recorded import cadence governs coverage; live probes retain their source interval.
-- REVERSIBLE: the down migration restores the exact 0007 function bodies.

-- Observation detail is untrusted JSON: reject malformed, fractional, zero,
-- negative, oversized or out-of-range values before casting to integer.
CREATE FUNCTION status_page_observation_interval(detail jsonb, source_interval integer)
RETURNS integer
LANGUAGE sql IMMUTABLE
AS $$
    SELECT coalesce(
        CASE WHEN detail->>'interval_seconds' ~ '^[0-9]{1,5}$' THEN
            CASE WHEN (detail->>'interval_seconds')::int BETWEEN 1 AND 86400
                 THEN (detail->>'interval_seconds')::int END
        END, source_interval)
$$;

CREATE OR REPLACE FUNCTION status_page_rebuild_observation_day(p_component uuid, p_day date)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
    d0 timestamptz := p_day::timestamp AT TIME ZONE 'UTC';
    d1 timestamptz := (p_day + 1)::timestamp AT TIME ZONE 'UTC';
    v_page uuid;
    r record;
BEGIN
    SELECT page_id INTO v_page FROM components WHERE id = p_component;
    IF v_page IS NULL THEN
        DELETE FROM component_observation_days WHERE component_id = p_component AND day = p_day;
        RETURN;
    END IF;

    WITH obs AS (
        SELECT h.observed_at AS t,
               h.status,
               h.observed_at + status_page_observation_horizon(status_page_observation_interval(h.detail, s.interval_seconds)) AS e
        FROM component_checks_history h
        JOIN status_sources s
          ON s.id = h.source_id AND s.component_id = h.component_id AND s.page_id = h.page_id
        WHERE h.component_id = p_component
          AND h.observed_at >= d0 AND h.observed_at < d1
    ),
    -- Each source's last observation before midnight still vouches for the
    -- first minutes of the day.
    carry AS (
        SELECT l.observed_at AS t,
               l.observed_at + status_page_observation_horizon(status_page_observation_interval(l.detail, s.interval_seconds)) AS e
        FROM status_sources s
        CROSS JOIN LATERAL (
            SELECT h.observed_at, h.detail
            FROM component_checks_history h
            WHERE h.source_id = s.id AND h.component_id = s.component_id AND h.observed_at < d0
            ORDER BY h.observed_at DESC
            LIMIT 1
        ) l
        WHERE s.component_id = p_component
    ),
    spans AS (
        SELECT greatest(t, d0) AS a, least(e, d1) AS b FROM obs
        UNION ALL
        SELECT greatest(t, d0), least(e, d1) FROM carry WHERE e > d0
    ),
    -- Union length of the spans: each span contributes only the part beyond the
    -- furthest end reached by the spans before it.
    reach AS (
        SELECT a, b,
               max(b) OVER (ORDER BY a, b ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS before_end
        FROM spans
    )
    SELECT
        (SELECT count(*) FROM obs)::int                                         AS checks,
        (SELECT count(*) FROM obs WHERE status = 'operational')::int            AS operational_checks,
        (SELECT status FROM obs WHERE status <> 'maintenance'
           ORDER BY CASE status WHEN 'operational' THEN 0 WHEN 'degraded' THEN 3
                                WHEN 'partial_outage' THEN 4 WHEN 'major_outage' THEN 5 END DESC
           LIMIT 1)                                                               AS worst_status,
        (SELECT min(t) FROM obs)                                                  AS first_observed_at,
        (SELECT max(t) FROM obs)                                                  AS last_observed_at,
        (SELECT coalesce(floor(sum(greatest(
             extract(epoch FROM b - greatest(a, coalesce(before_end, a))), 0))), 0)
         FROM reach)::int                                                         AS observed_seconds
    INTO r;

    IF r.checks = 0 THEN
        DELETE FROM component_observation_days WHERE component_id = p_component AND day = p_day;
        RETURN;
    END IF;

    INSERT INTO component_observation_days AS d
        (component_id, page_id, day, checks, operational_checks, worst_status,
         first_observed_at, last_observed_at, observed_seconds)
    VALUES
        (p_component, v_page, p_day, r.checks, r.operational_checks, r.worst_status,
         r.first_observed_at, r.last_observed_at, least(r.observed_seconds, 86400))
    ON CONFLICT (component_id, day) DO UPDATE SET
        page_id            = EXCLUDED.page_id,
        checks             = EXCLUDED.checks,
        operational_checks = EXCLUDED.operational_checks,
        worst_status       = EXCLUDED.worst_status,
        first_observed_at  = EXCLUDED.first_observed_at,
        last_observed_at   = EXCLUDED.last_observed_at,
        observed_seconds   = EXCLUDED.observed_seconds;
END
$$;

CREATE OR REPLACE FUNCTION status_page_observation_days_sync()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    r record;
BEGIN
    IF TG_OP = 'TRUNCATE' THEN
        DELETE FROM component_observation_days;
        RETURN NULL;
    END IF;

    IF TG_OP IN ('INSERT', 'UPDATE') THEN
        FOR r IN
            SELECT DISTINCT n.component_id, g.day::date AS day
            FROM new_rows n
            LEFT JOIN status_sources s ON s.id = n.source_id
            CROSS JOIN LATERAL generate_series(
                (n.observed_at AT TIME ZONE 'UTC')::date::timestamp,
                ((n.observed_at + coalesce(status_page_observation_horizon(status_page_observation_interval(n.detail, s.interval_seconds)),
                                           interval '1 day')) AT TIME ZONE 'UTC')::date::timestamp,
                interval '1 day') AS g(day)
            ORDER BY 1, 2
        LOOP
            PERFORM pg_advisory_xact_lock(20020, hashtext(r.component_id::text));
            PERFORM status_page_rebuild_observation_day(r.component_id, r.day);
        END LOOP;
    END IF;

    IF TG_OP IN ('DELETE', 'UPDATE') THEN
        FOR r IN
            SELECT DISTINCT o.component_id, g.day::date AS day
            FROM old_rows o
            LEFT JOIN status_sources s ON s.id = o.source_id
            CROSS JOIN LATERAL generate_series(
                (o.observed_at AT TIME ZONE 'UTC')::date::timestamp,
                ((o.observed_at + coalesce(status_page_observation_horizon(status_page_observation_interval(o.detail, s.interval_seconds)),
                                           interval '1 day')) AT TIME ZONE 'UTC')::date::timestamp,
                interval '1 day') AS g(day)
            ORDER BY 1, 2
        LOOP
            PERFORM pg_advisory_xact_lock(20020, hashtext(r.component_id::text));
            PERFORM status_page_rebuild_observation_day(r.component_id, r.day);
        END LOOP;
    END IF;

    RETURN NULL;
END
$$;

-- Rebuild existing derived rows affected by recorded cadences. No observations
-- are added, and days without observations remain gaps.
SELECT status_page_rebuild_observation_day(x.component_id, x.day)
FROM (
    SELECT d.component_id, d.day
    FROM component_observation_days d
    WHERE d.component_id IN (
        SELECT DISTINCT component_id FROM component_checks_history
        WHERE detail ? 'interval_seconds'
    )
) x
ORDER BY x.component_id, x.day;
