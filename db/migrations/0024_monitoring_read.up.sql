SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- CNPG custom queries (infra/apps-gitops status-page/incident-metrics-queries.yaml) run as
-- pg_monitor and export incident counts and times to Prometheus for the SRE
-- performance dashboard. They only read these three tables.
GRANT SELECT ON incidents, incident_updates, incident_components TO pg_monitor;
