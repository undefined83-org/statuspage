SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Lock first so no postmortem can commit between the check and the drop.
LOCK TABLE incidents IN ACCESS EXCLUSIVE MODE;
-- Dropping the columns would delete every postmortem, published or draft, so
-- refuse while any exist.
DO $$
BEGIN
 IF EXISTS (SELECT 1 FROM incidents WHERE postmortem_body IS NOT NULL) THEN
  RAISE EXCEPTION 'cannot revert 0025: % incident(s) have a postmortem', (SELECT count(*) FROM incidents WHERE postmortem_body IS NOT NULL);
 END IF;
END $$;
CREATE OR REPLACE FUNCTION incident_v1_touch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 NEW.updated_at=greatest(clock_timestamp(),OLD.updated_at+interval '1 microsecond');
 RETURN NEW;
END $$;
REVOKE SELECT (id, page_id, status, impact, started_at, resolved_at, withdrawn_at) ON incidents FROM pg_monitor;
GRANT SELECT ON incidents TO pg_monitor;
ALTER TABLE incidents DROP CONSTRAINT incidents_postmortem_complete;
ALTER TABLE incidents DROP COLUMN postmortem_published_at;
ALTER TABLE incidents DROP COLUMN postmortem_updated_at;
ALTER TABLE incidents DROP COLUMN postmortem_body;
