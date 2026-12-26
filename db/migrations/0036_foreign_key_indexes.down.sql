-- no-transaction
DROP INDEX CONCURRENTLY IF EXISTS incident_api_idempotency_page_idx;
DROP INDEX CONCURRENTLY IF EXISTS maintenance_components_page_idx;
DROP INDEX CONCURRENTLY IF EXISTS incident_components_page_idx;
DROP INDEX CONCURRENTLY IF EXISTS api_tokens_page_idx;
DROP INDEX CONCURRENTLY IF EXISTS status_sources_page_idx;
DROP INDEX CONCURRENTLY IF EXISTS subscriptions_page_idx;
DROP INDEX CONCURRENTLY IF EXISTS subscriptions_component_page_idx;
DROP INDEX CONCURRENTLY IF EXISTS component_checks_history_page_idx;
DROP INDEX CONCURRENTLY IF EXISTS component_checks_source_idx;
DROP INDEX CONCURRENTLY IF EXISTS component_checks_page_idx;
DROP INDEX CONCURRENTLY IF EXISTS component_checks_component_idx;
