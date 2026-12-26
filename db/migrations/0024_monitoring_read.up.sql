SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Monitoring custom queries run as pg_monitor and export incident counts and
-- timings to Prometheus. They only read these three tables.
GRANT SELECT ON incidents, incident_updates, incident_components TO pg_monitor;
