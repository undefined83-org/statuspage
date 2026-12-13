SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DROP INDEX maintenances_open_oneoff_idx;
ALTER TABLE maintenances DROP COLUMN auto_start, DROP COLUMN auto_complete;
