SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- The deletion records go with the table; the pages they describe were
-- already gone, so nothing else changes.
-- squawk-ignore ban-drop-table -- reverting 0031 removes the table it added; the deleted pages stay deleted
DROP TABLE page_deletions;
