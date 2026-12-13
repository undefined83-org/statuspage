SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE maintenances DROP COLUMN public_hidden;
ALTER TABLE components DROP COLUMN public_hidden;
