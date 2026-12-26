-- 0009 — status-page#25: recurring maintenance, and the Kener maintenance
-- history carried across the cutover.
--
-- REVERSIBLE (0009_recurring_maintenance.down.sql), to the 0006–0008 standard.
--
--   * maintenances gain `rrule`. NULL is the one-off window every row has been
--     so far; a rule makes the row a SERIES whose scheduled_start..scheduled_end
--     is the FIRST window. Occurrences are computed (UTC) by
--     `status_page_db::maintenance`, never stored ahead of time — a daily series
--     has no end. The CHECK below is a coarse shape guard for writes that bypass
--     the api; the full rule grammar is validated in Rust.
--   * maintenance_occurrences is RECORDED HISTORY: windows of a series that are
--     known to have happened (today: imported from Kener). The 90-day series
--     reads them; nothing derives them from the rule after the fact.
--   * import provenance (`import_source`, `import_id`) on both, unique per page,
--     so `status-admin import-kener-maintenance` is idempotent on the Kener ids.

ALTER TABLE maintenances
    ADD COLUMN rrule         text
        CONSTRAINT maintenances_rrule_check
        CHECK (rrule ~ '^FREQ=(DAILY|WEEKLY)(;(INTERVAL|BYDAY)=[A-Z0-9,]+)*$'),
    ADD COLUMN import_source text,
    ADD COLUMN import_id     text,
    -- A series is active (`scheduled`) or ended (`completed`). Its occurrences
    -- are in progress by the clock, so the operator states in between have no
    -- meaning for it.
    ADD CONSTRAINT maintenances_recurring_status_check
        CHECK (rrule IS NULL OR status IN ('scheduled', 'completed')),
    ADD CONSTRAINT maintenances_import_check
        CHECK ((import_source IS NULL) = (import_id IS NULL)),
    ADD CONSTRAINT maintenances_import_key UNIQUE (page_id, import_source, import_id);

CREATE TABLE maintenance_occurrences (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    maintenance_id uuid NOT NULL,
    page_id        uuid NOT NULL REFERENCES pages (id) ON DELETE CASCADE,
    starts_at      timestamptz NOT NULL,
    ends_at        timestamptz NOT NULL,
    -- What the source system called the window: Kener's `COMPLETED`, or
    -- `SCHEDULED` for a window that passed without Kener ever closing it.
    source_status  text,
    import_source  text,
    import_id      text,
    created_at     timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT maintenance_occurrences_window_check CHECK (ends_at > starts_at),
    CONSTRAINT maintenance_occurrences_import_check
        CHECK ((import_source IS NULL) = (import_id IS NULL)),
    -- One record per window of a series.
    CONSTRAINT maintenance_occurrences_start_key UNIQUE (maintenance_id, starts_at),
    CONSTRAINT maintenance_occurrences_import_key UNIQUE (page_id, import_source, import_id),
    -- On the series' own page, structurally (the 0006 pattern).
    FOREIGN KEY (maintenance_id, page_id) REFERENCES maintenances (id, page_id) ON DELETE CASCADE
);
CREATE INDEX maintenance_occurrences_page_idx ON maintenance_occurrences (page_id, starts_at);
