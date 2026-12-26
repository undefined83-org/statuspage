SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Reminders cannot be kept under the old checks: unsent ones are dropped,
-- and so is the record of sent ones.
DELETE FROM notification_outbox WHERE kind = 'maintenance_reminder';
DELETE FROM notification_events WHERE kind = 'maintenance_reminder';
ALTER TABLE notification_outbox DROP CONSTRAINT notification_outbox_kind_check;
ALTER TABLE notification_outbox ADD CONSTRAINT notification_outbox_kind_check CHECK (kind IN (
    'verify',
    'incident_created', 'incident_updated', 'incident_resolved',
    'maintenance_scheduled', 'maintenance_started', 'maintenance_completed'));
ALTER TABLE notification_events DROP CONSTRAINT notification_events_kind_check;
ALTER TABLE notification_events ADD CONSTRAINT notification_events_kind_check CHECK (kind IN (
    'incident_created', 'incident_updated', 'incident_resolved',
    'maintenance_scheduled', 'maintenance_started', 'maintenance_completed'));
