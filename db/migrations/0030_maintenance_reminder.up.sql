SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- status-page#32: subscribers get a reminder 60 minutes before a one-off
-- maintenance starts. Both notice tables accept the new kind; every value
-- they allowed before is still allowed.
-- squawk-ignore ban-drop-constraint -- replaced at once by a wider check below; no value it allowed is refused
ALTER TABLE notification_outbox DROP CONSTRAINT notification_outbox_kind_check;
-- squawk-ignore constraint-missing-not-valid -- DROP CONSTRAINT above already holds ACCESS EXCLUSIVE in this transaction; the outbox is small
ALTER TABLE notification_outbox ADD CONSTRAINT notification_outbox_kind_check CHECK (kind IN (
    'verify',
    'incident_created', 'incident_updated', 'incident_resolved',
    'maintenance_scheduled', 'maintenance_reminder', 'maintenance_started', 'maintenance_completed'));
-- squawk-ignore ban-drop-constraint -- replaced at once by a wider check below; no value it allowed is refused
ALTER TABLE notification_events DROP CONSTRAINT notification_events_kind_check;
-- squawk-ignore constraint-missing-not-valid -- DROP CONSTRAINT above already holds ACCESS EXCLUSIVE in this transaction; the table is small
ALTER TABLE notification_events ADD CONSTRAINT notification_events_kind_check CHECK (kind IN (
    'incident_created', 'incident_updated', 'incident_resolved',
    'maintenance_scheduled', 'maintenance_reminder', 'maintenance_started', 'maintenance_completed'));
