SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- squawk-ignore ban-drop-table -- Rollback removes metric points after writers are stopped.
DROP TABLE metric_points;
-- squawk-ignore ban-drop-table -- Rollback removes metric definitions after writers are stopped.
DROP TABLE metrics;
