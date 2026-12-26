-- status-page#41: source edits and deletions keep the daily rollup current.
-- REVERSIBLE: the down drops the triggers, their functions and the column.
-- No backfill: the migration reads no history (#40: a history scan in a
-- migration blocked startup for about 7 minutes).

-- The longest cadence a source has had since 0020. Rows built under an older,
-- longer cadence can carry its coverage further than the current horizon, so a
-- delete must reach that far. NULL means no edit since 0020: the current cadence.
ALTER TABLE status_sources ADD COLUMN max_interval_seconds integer;

CREATE FUNCTION status_page_source_max_interval()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.max_interval_seconds := greatest(OLD.max_interval_seconds, OLD.interval_seconds, NEW.interval_seconds);
  RETURN NEW;
END
$$;
CREATE TRIGGER status_sources_max_interval BEFORE UPDATE OF interval_seconds ON status_sources
  FOR EACH ROW WHEN (OLD.interval_seconds IS DISTINCT FROM NEW.interval_seconds)
  EXECUTE FUNCTION status_page_source_max_interval();

-- DELETE. Through the FK cascade the history went after the source row, so the
-- sync trigger could not read the cadence and rebuilt only up to one day past
-- each observation. Deleting the history first, while the source exists, gives
-- the sync trigger the current horizon; the days further out that a longer past
-- cadence reached are rebuilt here. The cascade then finds nothing.
CREATE FUNCTION status_page_source_delete_history()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE far date[];
BEGIN
  -- Row locks on the component's sources before the advisory lock the history
  -- triggers take, so a probe holding a source's FK lock finishes first.
  PERFORM 1 FROM status_sources WHERE component_id=OLD.component_id ORDER BY id FOR UPDATE;
  SELECT array_agg(DISTINCT g.day::date) INTO far
  FROM component_checks_history h CROSS JOIN LATERAL generate_series(
      ((h.observed_at AT TIME ZONE 'UTC')::date+2)::timestamp,
      ((h.observed_at+status_page_observation_horizon(status_page_observation_interval(h.detail,
          greatest(OLD.interval_seconds,OLD.max_interval_seconds)))) AT TIME ZONE 'UTC')::date::timestamp,
      interval '1 day') g(day)
  WHERE h.source_id=OLD.id AND h.component_id=OLD.component_id;
  DELETE FROM component_checks_history
  WHERE source_id=OLD.id AND component_id=OLD.component_id AND page_id=OLD.page_id;
  IF far IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(20020, hashtext(OLD.component_id::text));
    PERFORM status_page_rebuild_observation_day(o.component_id,o.day)
    FROM component_observation_days o
    WHERE o.component_id=OLD.component_id AND o.day=ANY(far) ORDER BY o.day;
  END IF;
  RETURN OLD;
END
$$;
CREATE TRIGGER status_sources_delete_history BEFORE DELETE ON status_sources
  FOR EACH ROW EXECUTE FUNCTION status_page_source_delete_history();

-- CADENCE EDIT. A cadence applies from now on: finished days keep the totals of
-- the cadence they were observed under. Rows from yesterday on (including any
-- future rows) are the ones live and upcoming observations still reach, so they
-- are rebuilt now: a few indexed component-days per edited source.
CREATE FUNCTION status_page_source_cadence_sync()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(20020, hashtext(NEW.component_id::text));
  PERFORM status_page_rebuild_observation_day(o.component_id,o.day)
  FROM component_observation_days o
  WHERE o.component_id=NEW.component_id AND o.day>=(now() AT TIME ZONE 'UTC')::date-1
  ORDER BY o.day;
  RETURN NULL;
END
$$;
CREATE TRIGGER status_sources_cadence_sync AFTER UPDATE OF interval_seconds ON status_sources
  FOR EACH ROW WHEN (OLD.interval_seconds IS DISTINCT FROM NEW.interval_seconds)
  EXECUTE FUNCTION status_page_source_cadence_sync();
