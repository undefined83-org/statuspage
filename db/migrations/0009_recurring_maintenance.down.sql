-- 0009 down — restore the 0008 schema exactly (names included), so a pre-#25
-- image runs against the result.
--
-- The 0008 schema cannot hold two things 0009 can. Neither goes silently: each
-- is written to audit_log on its own page first (actor `migration:0009-down`).
--
--   1. Recorded occurrences. Per series, the count, the first start and last
--      end, and the source ids are recorded; the rows go. Imported history comes
--      back by upgrading again and re-running the importer (it is keyed on the
--      Kener ids).
--   2. Series. 0008 has no way to say "every night", and keeping a series as a
--      one-off of its first window would invent a maintenance nobody scheduled.
--      Each series is recorded in full (title, body, rule, window, status,
--      components, import ids) and deleted; its component links cascade.
--
-- One-off maintenances are kept exactly as they are.

-- --- 1. recorded occurrences -------------------------------------------------------
INSERT INTO audit_log (page_id, actor, action, entity_type, entity_id, before, after)
SELECT page_id,
       'migration:0009-down',
       'drop_occurrences',
       'maintenance',
       maintenance_id,
       jsonb_build_object(
           'count', count(*),
           'first_start', min(starts_at),
           'last_end', max(ends_at),
           'import_ids', jsonb_agg(import_id ORDER BY starts_at) FILTER (WHERE import_id IS NOT NULL)),
       NULL
FROM maintenance_occurrences
GROUP BY page_id, maintenance_id;

DROP TABLE maintenance_occurrences;

-- --- 2. series -------------------------------------------------------------------------
INSERT INTO audit_log (page_id, actor, action, entity_type, entity_id, before, after)
SELECT m.page_id,
       'migration:0009-down',
       'drop_recurring',
       'maintenance',
       m.id,
       jsonb_build_object(
           'title', m.title,
           'body', m.body,
           'rrule', m.rrule,
           'status', m.status,
           'scheduled_start', m.scheduled_start,
           'scheduled_end', m.scheduled_end,
           'import_source', m.import_source,
           'import_id', m.import_id,
           'component_ids', coalesce((
               SELECT jsonb_agg(mc.component_id ORDER BY mc.created_at, mc.component_id)
               FROM maintenance_components mc
               WHERE mc.maintenance_id = m.id AND mc.page_id = m.page_id), '[]'::jsonb)),
       NULL
FROM maintenances m
WHERE m.rrule IS NOT NULL;

DELETE FROM maintenances WHERE rrule IS NOT NULL;

ALTER TABLE maintenances
    DROP CONSTRAINT maintenances_import_key,
    DROP CONSTRAINT maintenances_import_check,
    DROP CONSTRAINT maintenances_recurring_status_check,
    DROP COLUMN import_id,
    DROP COLUMN import_source,
    DROP COLUMN rrule;
