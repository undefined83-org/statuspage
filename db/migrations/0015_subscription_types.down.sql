-- Preserve the new preferences in the audit trail before removing their schema.
INSERT INTO audit_log(page_id,actor,action,entity_type,entity_id,before)
 SELECT page_id,'migration:0015-down','archive_preferences','subscriber',subscriber_id,
 jsonb_build_object('incident_id',incident_id,'created_at',created_at,'ended_at',ended_at) FROM incident_subscriptions;
INSERT INTO audit_log(page_id,actor,action,entity_type,entity_id,before)
 SELECT page_id,'migration:0015-down','archive_preferences','subscriber',id,
 jsonb_build_object('pending_subscription',pending_subscription) FROM subscribers WHERE pending_subscription IS NOT NULL;
DROP INDEX incident_updates_forecast_idx;
DROP INDEX incidents_forecast_idx;
DROP TABLE notification_events;
DROP TABLE incident_subscriptions;
ALTER TABLE subscribers DROP COLUMN pending_subscription;
