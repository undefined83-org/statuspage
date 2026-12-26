SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

-- Only explicit opt-ins can be displayed. Older writers leave this false.
ALTER TABLE metrics ADD COLUMN show_on_page boolean DEFAULT false;
