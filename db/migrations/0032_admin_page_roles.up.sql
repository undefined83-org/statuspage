SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- status-page#32: per-page roles (ADR 0001, "Session cookie"). A signed-in
-- user who is not a global admin reaches a page only through a row here:
-- viewer reads the page, editor also runs incidents and maintenance, owner
-- also changes the page's settings, components and roles. No row: the page
-- answers 404, so its existence does not leak.
CREATE TABLE admin_page_roles (
    page_id    uuid NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    user_id    text NOT NULL REFERENCES admin_users(user_id) ON DELETE CASCADE,
    role       text NOT NULL CHECK (role IN ('owner', 'editor', 'viewer')),
    granted_by text NOT NULL,
    granted_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (page_id, user_id)
);
-- squawk-ignore require-concurrent-index-creation -- the table is created empty in this same transaction
CREATE INDEX admin_page_roles_user ON admin_page_roles (user_id);
