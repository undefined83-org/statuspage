-- 0007 down — remove the observation rollup. Lossless: every row is derived
-- from component_checks_history, which this does not touch, and re-applying
-- 0007 rebuilds the table from it.
DROP TRIGGER component_checks_history_days_truncate ON component_checks_history;
DROP TRIGGER component_checks_history_days_delete ON component_checks_history;
DROP TRIGGER component_checks_history_days_update ON component_checks_history;
DROP TRIGGER component_checks_history_days_insert ON component_checks_history;
DROP FUNCTION status_page_observation_days_sync();
DROP FUNCTION status_page_rebuild_observation_day(uuid, date);
DROP FUNCTION status_page_observation_horizon(integer);
DROP TABLE component_observation_days;
