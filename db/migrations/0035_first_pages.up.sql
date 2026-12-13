SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

-- One self-service page per account. Roles may be transferred independently.
CREATE TABLE first_pages (
  user_id text PRIMARY KEY REFERENCES admin_users(user_id) ON DELETE CASCADE,
  page_id uuid NOT NULL UNIQUE REFERENCES pages(id) ON DELETE CASCADE
);
