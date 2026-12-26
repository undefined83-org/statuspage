-- no-transaction
-- Index every foreign key that had no usable index (status-page#74, safe-migrations rule 14), so
-- deleting a page or a component no longer scans each child table once per deleted row. The
-- partial component_checks_one_pending_per_source index cannot serve the source foreign key.
-- The runner runs this file outside a transaction, one statement at a time, with lock_timeout 5s.
-- squawk-ignore ban-concurrent-index-creation-in-transaction, require-lock-timeout, require-statement-timeout -- no-transaction file; the runner sets lock_timeout and builds have no statement deadline
CREATE INDEX CONCURRENTLY IF NOT EXISTS component_checks_component_idx ON component_checks(component_id);
-- squawk-ignore ban-concurrent-index-creation-in-transaction -- no-transaction file, run outside the runner's transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS component_checks_page_idx ON component_checks(page_id);
-- squawk-ignore ban-concurrent-index-creation-in-transaction -- no-transaction file, run outside the runner's transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS component_checks_source_idx ON component_checks(source_id);
-- squawk-ignore ban-concurrent-index-creation-in-transaction -- no-transaction file, run outside the runner's transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS component_checks_history_page_idx ON component_checks_history(page_id);
-- squawk-ignore ban-concurrent-index-creation-in-transaction -- no-transaction file, run outside the runner's transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS subscriptions_component_page_idx ON subscriptions(component_id, page_id) WHERE component_id IS NOT NULL;
-- squawk-ignore ban-concurrent-index-creation-in-transaction -- no-transaction file, run outside the runner's transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS subscriptions_page_idx ON subscriptions(page_id);
-- squawk-ignore ban-concurrent-index-creation-in-transaction -- no-transaction file, run outside the runner's transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS status_sources_page_idx ON status_sources(page_id);
-- squawk-ignore ban-concurrent-index-creation-in-transaction -- no-transaction file, run outside the runner's transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS api_tokens_page_idx ON api_tokens(page_id) WHERE page_id IS NOT NULL;
-- squawk-ignore ban-concurrent-index-creation-in-transaction -- no-transaction file, run outside the runner's transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS incident_components_page_idx ON incident_components(page_id);
-- squawk-ignore ban-concurrent-index-creation-in-transaction -- no-transaction file, run outside the runner's transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS maintenance_components_page_idx ON maintenance_components(page_id);
-- squawk-ignore ban-concurrent-index-creation-in-transaction -- no-transaction file, run outside the runner's transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS incident_api_idempotency_page_idx ON incident_api_idempotency(page_id);
