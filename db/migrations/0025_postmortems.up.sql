SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- status-page#32: a postmortem is written after an incident, kept as a draft
-- until it is published, and shown on the incident's public page from then on.
ALTER TABLE incidents ADD COLUMN postmortem_body text;
ALTER TABLE incidents ADD COLUMN postmortem_updated_at timestamptz;
ALTER TABLE incidents ADD COLUMN postmortem_published_at timestamptz;
ALTER TABLE incidents ADD CONSTRAINT incidents_postmortem_complete CHECK (
 (postmortem_body IS NULL AND postmortem_updated_at IS NULL AND postmortem_published_at IS NULL)
 OR (postmortem_body IS NOT NULL AND postmortem_updated_at IS NOT NULL)
) NOT VALID;
-- squawk-ignore constraint-missing-not-valid -- The columns are new in this transaction, so every row is NULL and ADD COLUMN already holds the table lock.
ALTER TABLE incidents VALIDATE CONSTRAINT incidents_postmortem_complete;

-- The monitoring role (0024) reads whole tables; narrow incidents to the
-- columns its queries use so it never sees a draft.
REVOKE SELECT ON incidents FROM pg_monitor;
GRANT SELECT (id, page_id, status, impact, started_at, resolved_at, withdrawn_at) ON incidents TO pg_monitor;

-- A draft is private: saving or deleting one leaves the public modification
-- time (/api/v2, feeds) where it was.
CREATE OR REPLACE FUNCTION incident_v1_touch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.postmortem_published_at IS NULL AND NEW.postmortem_published_at IS NULL
  AND (NEW.postmortem_body IS DISTINCT FROM OLD.postmortem_body
   OR NEW.postmortem_updated_at IS DISTINCT FROM OLD.postmortem_updated_at)
  AND to_jsonb(NEW) - '{postmortem_body,postmortem_updated_at,updated_at}'::text[]
   = to_jsonb(OLD) - '{postmortem_body,postmortem_updated_at,updated_at}'::text[] THEN
  NEW.updated_at=OLD.updated_at;
  RETURN NEW;
 END IF;
 NEW.updated_at=greatest(clock_timestamp(),OLD.updated_at+interval '1 microsecond');
 RETURN NEW;
END $$;
