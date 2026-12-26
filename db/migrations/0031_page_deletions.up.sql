SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- status-page#32: deleting a page cascades to its audit_log rows, so the
-- record that the page existed and who deleted it lives here instead. No
-- foreign key: the page row is gone when this row is written.
CREATE TABLE page_deletions (
    page_id     uuid PRIMARY KEY,
    slug        text NOT NULL,
    name        text NOT NULL,
    created_at  timestamptz NOT NULL,
    deleted_by  text NOT NULL,
    deleted_at  timestamptz NOT NULL DEFAULT now(),
    -- Row counts of what the cascade removed, e.g. {"incidents": 3}.
    removed     jsonb NOT NULL
);
