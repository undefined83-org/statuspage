-- 0007 — status-page#20 item 4: the per-component, per-UTC-day observation
-- rollup behind the public 90-day series.
--
-- REVERSIBLE (0007_observation_days.down.sql). The table is DERIVED from
-- component_checks_history and nothing else, so dropping it loses nothing and
-- re-applying rebuilds it.
--
-- WHY A ROLLUP. The series is read on every public render. Computing it from raw
-- history means sorting every observation in the window for every component on
-- the page: 90 days at a 30s interval is ~260k rows per component. This table
-- holds one row per (component, day that has observations).
--
-- WHAT A ROW SAYS. Facts only — counts, the worst status seen, the first and
-- last observation, and how many seconds of the day the observations vouch for.
-- It does NOT decide the day's public status. That rule lives in Rust
-- (`status_page_db::daily`) where it is unit-tested, and a day with no row is a
-- GAP, never a quiet day.
--
-- COVERAGE. An observation vouches for [observed_at, observed_at + horizon),
-- where horizon = max(3 x the source's interval, 60s) — the same rule
-- `freshness.rs` uses to call an observation stale. observed_seconds is the
-- length of the UNION of those intervals clipped to the day, including the
-- carry-in from each source's last observation before midnight. A prober that
-- stopped at 10:00 leaves the rest of the day uncovered, which is the point.

CREATE TABLE component_observation_days (
    component_id       uuid NOT NULL,
    page_id            uuid NOT NULL REFERENCES pages (id) ON DELETE CASCADE,
    day                date NOT NULL,                       -- UTC
    checks             integer NOT NULL CHECK (checks > 0),
    operational_checks integer NOT NULL CHECK (operational_checks BETWEEN 0 AND checks),
    -- Worst reported status that day, ignoring `maintenance` (which says nothing
    -- about whether the service worked). NULL when every observation was
    -- maintenance.
    worst_status       text CHECK (worst_status IN ('operational','degraded','partial_outage','major_outage')),
    first_observed_at  timestamptz NOT NULL,
    last_observed_at   timestamptz NOT NULL,
    observed_seconds   integer NOT NULL CHECK (observed_seconds BETWEEN 0 AND 86400),
    PRIMARY KEY (component_id, day),
    FOREIGN KEY (component_id, page_id) REFERENCES components (id, page_id) ON DELETE CASCADE
);
CREATE INDEX component_observation_days_page_idx ON component_observation_days (page_id, day);

-- How long one observation vouches for. Mirrors freshness.rs
-- (STALE_INTERVAL_MULTIPLIER = 3, STALE_FLOOR_SECONDS = 60).
CREATE FUNCTION status_page_observation_horizon(interval_seconds integer)
RETURNS interval
LANGUAGE sql IMMUTABLE
AS $$ SELECT make_interval(secs => greatest(3 * interval_seconds, 60)) $$;

-- Recompute ONE (component, UTC day) row from history. Idempotent and
-- order-independent: it reads what is committed (plus the caller's own writes)
-- and overwrites, so the result never depends on the order rows arrived in.
CREATE FUNCTION status_page_rebuild_observation_day(p_component uuid, p_day date)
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
               h.observed_at + status_page_observation_horizon(s.interval_seconds) AS e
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
               l.observed_at + status_page_observation_horizon(s.interval_seconds) AS e
        FROM status_sources s
        CROSS JOIN LATERAL (
            SELECT h.observed_at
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

-- Statement-level maintenance from the history table itself, so EVERY writer —
-- the prober, an import, a fixture, a cascade delete — keeps the rollup true.
--
-- A changed observation affects the day it falls on and every day its horizon
-- reaches into. When its source is already gone (cascade) the horizon is
-- unknown, so the next day is rebuilt too.
--
-- The advisory lock serialises rebuilds per component (taken in component order,
-- so two multi-component statements cannot deadlock). Under READ COMMITTED each
-- rebuild statement takes a fresh snapshot after the lock is granted, so the
-- second of two concurrent probe results sees the first one's row instead of
-- overwriting the rollup without it. The two-key form keeps these locks out of
-- the single-bigint keyspace the migrator and the scheduler use.
CREATE FUNCTION status_page_observation_days_sync()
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
                ((n.observed_at + coalesce(status_page_observation_horizon(s.interval_seconds),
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
                ((o.observed_at + coalesce(status_page_observation_horizon(s.interval_seconds),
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

CREATE TRIGGER component_checks_history_days_insert
    AFTER INSERT ON component_checks_history
    REFERENCING NEW TABLE AS new_rows
    FOR EACH STATEMENT EXECUTE FUNCTION status_page_observation_days_sync();

CREATE TRIGGER component_checks_history_days_update
    AFTER UPDATE ON component_checks_history
    REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
    FOR EACH STATEMENT EXECUTE FUNCTION status_page_observation_days_sync();

CREATE TRIGGER component_checks_history_days_delete
    AFTER DELETE ON component_checks_history
    REFERENCING OLD TABLE AS old_rows
    FOR EACH STATEMENT EXECUTE FUNCTION status_page_observation_days_sync();

CREATE TRIGGER component_checks_history_days_truncate
    AFTER TRUNCATE ON component_checks_history
    FOR EACH STATEMENT EXECUTE FUNCTION status_page_observation_days_sync();

-- Backfill from the history that already exists. Days with no observation get
-- no row: they are gaps, and a gap is what the series must show for them.
SELECT status_page_rebuild_observation_day(x.component_id, x.day)
FROM (
    SELECT DISTINCT component_id, (observed_at AT TIME ZONE 'UTC')::date AS day
    FROM component_checks_history
) x
ORDER BY x.component_id, x.day;
