-- Reverting removes only the import's uniqueness guarantee, never history.
-- REVERT_FLOOR remains 5; this migration has a complete down path.
DROP INDEX cch_kener_history_source_observed_idx;
DROP INDEX cch_non_kener_history_source_observed_idx;
