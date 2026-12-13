SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- The rows are short-lived counters; reverting loses at most one window of counts.
-- squawk-ignore ban-drop-table -- reverting 0033 removes the table it added
DROP TABLE rate_limits;
