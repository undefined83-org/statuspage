-- STATUS-5: the Component -> Incident edge of the vertical slice, plus the
-- tenant-isolation constraints the public render depends on (cr !20).
--
-- An incident may name the component it affects; nullable so a page-wide incident
-- names none. Both relationships that feed the PUBLIC page must be same-page or a
-- viewer could see another page's data:
--   * incident.component_id -> the "Affects" component name
--   * incident_update.body   -> the update text under an incident
-- Handler checks alone are too weak (any import/manual/future write bypasses
-- them), so enforce it in the schema with composite FKs on (child, page_id) ->
-- parent(id, page_id) — the same pattern status_sources already uses against
-- components(id, page_id). Render queries filter on both columns defensively too.
--
-- Forward-only per the ADR migration rule (no down).

-- Component edge. components(id, page_id) is ALREADY UNIQUE (0001_core.sql) as
-- the status_sources FK target, so the composite FK references it directly.
-- ON DELETE SET NULL (component_id) — PG15+ column-scoped — nulls only
-- component_id on component delete, keeping the incident (and its NOT NULL
-- page_id) as unlinked history.
ALTER TABLE incidents
    ADD COLUMN component_id uuid,
    ADD CONSTRAINT incidents_component_fkey
        FOREIGN KEY (component_id, page_id) REFERENCES components (id, page_id)
        ON DELETE SET NULL (component_id);

CREATE INDEX incidents_component_idx ON incidents (component_id);

-- Update edge. incident_updates already has a single-column FK to incidents(id);
-- swap it for a composite FK so an update can't reference an incident on another
-- page. Needs a composite unique target on incidents first.
ALTER TABLE incidents ADD CONSTRAINT incidents_id_page_key UNIQUE (id, page_id);

ALTER TABLE incident_updates
    DROP CONSTRAINT incident_updates_incident_id_fkey,
    ADD CONSTRAINT incident_updates_incident_fkey
        FOREIGN KEY (incident_id, page_id) REFERENCES incidents (id, page_id)
        ON DELETE CASCADE;
