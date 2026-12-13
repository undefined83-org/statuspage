-- Lossless: max_interval_seconds is only a delete reach; nothing reads it otherwise.
DROP TRIGGER status_sources_cadence_sync ON status_sources;
DROP FUNCTION status_page_source_cadence_sync();
DROP TRIGGER status_sources_delete_history ON status_sources;
DROP FUNCTION status_page_source_delete_history();
DROP TRIGGER status_sources_max_interval ON status_sources;
DROP FUNCTION status_page_source_max_interval();
ALTER TABLE status_sources DROP COLUMN max_interval_seconds;
