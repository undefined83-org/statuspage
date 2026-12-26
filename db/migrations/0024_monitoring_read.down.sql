SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

REVOKE SELECT ON incidents, incident_updates, incident_components FROM pg_monitor;
