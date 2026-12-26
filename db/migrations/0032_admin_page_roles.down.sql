SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Without the table, users who are not global admins lose page access again.
-- squawk-ignore ban-drop-table -- reverting 0032 removes the table it added
DROP TABLE admin_page_roles;
