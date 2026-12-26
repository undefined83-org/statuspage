DROP INDEX incidents_uptime_page_start_idx;
DROP FUNCTION status_page_rebuild_observation_day(uuid,date);
ALTER FUNCTION status_page_rebuild_observation_day_counts(uuid,date)
  RENAME TO status_page_rebuild_observation_day;
DROP FUNCTION status_page_day_durations(uuid,date,timestamptz);
ALTER TABLE component_observation_days DROP COLUMN major_seconds,
  DROP COLUMN partial_seconds,DROP COLUMN degraded_seconds;
