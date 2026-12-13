SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- status-page#32: the component status changes an incident update made, shown
-- on that update as Statuspage's `affected_components`. The name is kept as it
-- was at the time, so the history reads the same after a rename. The page is
-- the update's own page; there is no second page_id that could disagree.
CREATE TABLE incident_update_components (
    update_id    uuid NOT NULL REFERENCES incident_updates (id) ON DELETE CASCADE,
    component_id uuid NOT NULL,
    name         text NOT NULL,
    old_status   text NOT NULL,
    new_status   text NOT NULL,
    position     integer NOT NULL,
    PRIMARY KEY (update_id, component_id)
);
