-- 0006 — status-page#20 items 5 and 6: multi-component incidents and
-- maintenances, and the maintenance `verifying` state.
--
-- REVERSIBLE (0006_component_links.down.sql). 0001–0005 are forward-only; this
-- is the first migration with a tested down, because #20 requires the upgrade to
-- roll back against a populated database. See docs/MIGRATION-RECOVERY.md.
--
-- Page isolation is structural, exactly as 0004 made it for the singular edge:
-- every link row carries page_id, and BOTH of its parents are referenced through
-- composite (id, page_id) keys, so a link cannot join an incident or maintenance
-- on page A to a component on page B even when a write bypasses the handlers.

-- --- maintenance: the `verifying` state --------------------------------------
-- The work is done and the operator is confirming it held. It is neither
-- in_progress (nothing is being changed any more) nor completed (nobody has
-- said it is fine yet).
ALTER TABLE maintenances DROP CONSTRAINT maintenances_status_check;
ALTER TABLE maintenances ADD CONSTRAINT maintenances_status_check
    CHECK (status IN ('scheduled', 'in_progress', 'verifying', 'completed'));

-- Composite target for maintenance_components, the same shape 0004 gave
-- incidents (incidents_id_page_key).
ALTER TABLE maintenances ADD CONSTRAINT maintenances_id_page_key UNIQUE (id, page_id);

-- --- incident -> components (a set) -------------------------------------------
CREATE TABLE incident_components (
    incident_id  uuid NOT NULL,
    component_id uuid NOT NULL,
    page_id      uuid NOT NULL REFERENCES pages (id) ON DELETE CASCADE,
    -- Link order. The down migration has to collapse a set back to the single
    -- column it came from and does so by earliest link, so an incident that was
    -- singular before this migration gets exactly its original component back.
    created_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (incident_id, component_id),
    FOREIGN KEY (incident_id, page_id) REFERENCES incidents (id, page_id) ON DELETE CASCADE,
    -- Deleting a component removes the LINK and keeps the incident, which is
    -- what 0004's `ON DELETE SET NULL (component_id)` did for the singular edge.
    FOREIGN KEY (component_id, page_id) REFERENCES components (id, page_id) ON DELETE CASCADE
);
CREATE INDEX incident_components_component_idx ON incident_components (component_id);

-- Every existing singular link becomes a one-element set. The link keeps the
-- incident's own created_at so the order above is the order things happened.
INSERT INTO incident_components (incident_id, component_id, page_id, created_at)
SELECT id, component_id, page_id, created_at
FROM incidents
WHERE component_id IS NOT NULL;

-- Dropping the column drops incidents_component_fkey and incidents_component_idx
-- with it; the down migration recreates both under the same names.
ALTER TABLE incidents DROP COLUMN component_id;

-- --- maintenance -> components (a set) ----------------------------------------
CREATE TABLE maintenance_components (
    maintenance_id uuid NOT NULL,
    component_id   uuid NOT NULL,
    page_id        uuid NOT NULL REFERENCES pages (id) ON DELETE CASCADE,
    created_at     timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (maintenance_id, component_id),
    FOREIGN KEY (maintenance_id, page_id) REFERENCES maintenances (id, page_id) ON DELETE CASCADE,
    FOREIGN KEY (component_id, page_id) REFERENCES components (id, page_id) ON DELETE CASCADE
);
CREATE INDEX maintenance_components_component_idx ON maintenance_components (component_id);
