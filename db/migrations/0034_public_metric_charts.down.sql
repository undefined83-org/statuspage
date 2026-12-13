SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

-- Rolling back leaves the measurements untouched. Republishing requires a new opt-in.
ALTER TABLE metrics DROP COLUMN show_on_page;
