-- 0006 down — restore the 0005 schema exactly (column, constraint and index
-- names included), so a pre-0006 image runs against the result.
--
-- The 0005 schema cannot hold everything 0006 can, so three things are
-- narrowed. None of them is dropped silently: each narrowing writes an
-- audit_log row on the affected entity's page BEFORE the data goes, carrying
-- what was there (`before`) and what remains (`after`). The audit trail is the
-- one place the old schema can still hold the information, and it is
-- page-scoped like everything else.
--
--   1. An incident linked to several components keeps ONE: the earliest link
--      (then the lowest component id, so the choice is deterministic). An
--      incident migrated up from a singular link gets exactly that link back.
--   2. Maintenance component links have no 0005 column at all.
--   3. `verifying` maintenances become `in_progress` — the work is not
--      confirmed, so `completed` would claim more than is known.
--
-- No audit rows are deleted, and nothing outside these tables is touched.

-- --- 1. incidents: set -> single column ----------------------------------------
ALTER TABLE incidents ADD COLUMN component_id uuid;

UPDATE incidents i
SET component_id = first_link.component_id
FROM (
    SELECT DISTINCT ON (incident_id) incident_id, component_id
    FROM incident_components
    ORDER BY incident_id, created_at, component_id
) first_link
WHERE first_link.incident_id = i.id;

INSERT INTO audit_log (page_id, actor, action, entity_type, entity_id, before, after)
SELECT ic.page_id,
       'migration:0006-down',
       'narrow_components',
       'incident',
       ic.incident_id,
       jsonb_build_object('component_ids',
           jsonb_agg(ic.component_id ORDER BY ic.created_at, ic.component_id)),
       jsonb_build_object('component_id', i.component_id)
FROM incident_components ic
JOIN incidents i ON i.id = ic.incident_id AND i.page_id = ic.page_id
GROUP BY ic.page_id, ic.incident_id, i.component_id
HAVING count(*) > 1;

ALTER TABLE incidents
    ADD CONSTRAINT incidents_component_fkey
        FOREIGN KEY (component_id, page_id) REFERENCES components (id, page_id)
        ON DELETE SET NULL (component_id);
CREATE INDEX incidents_component_idx ON incidents (component_id);

DROP TABLE incident_components;

-- --- 2. maintenances: links have nowhere to go -----------------------------------
INSERT INTO audit_log (page_id, actor, action, entity_type, entity_id, before, after)
SELECT mc.page_id,
       'migration:0006-down',
       'narrow_components',
       'maintenance',
       mc.maintenance_id,
       jsonb_build_object('component_ids',
           jsonb_agg(mc.component_id ORDER BY mc.created_at, mc.component_id)),
       jsonb_build_object('component_ids', '[]'::jsonb)
FROM maintenance_components mc
GROUP BY mc.page_id, mc.maintenance_id;

DROP TABLE maintenance_components;

-- --- 3. maintenances: verifying -> in_progress ------------------------------------
INSERT INTO audit_log (page_id, actor, action, entity_type, entity_id, before, after)
SELECT page_id,
       'migration:0006-down',
       'narrow_status',
       'maintenance',
       id,
       jsonb_build_object('status', 'verifying'),
       jsonb_build_object('status', 'in_progress')
FROM maintenances
WHERE status = 'verifying';

UPDATE maintenances SET status = 'in_progress' WHERE status = 'verifying';

ALTER TABLE maintenances DROP CONSTRAINT maintenances_id_page_key;
ALTER TABLE maintenances DROP CONSTRAINT maintenances_status_check;
ALTER TABLE maintenances ADD CONSTRAINT maintenances_status_check
    CHECK (status IN ('scheduled', 'in_progress', 'completed'));
