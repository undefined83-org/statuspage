-- Nullable bounds have no defaults or backfill. Existing rows are untouched.
ALTER TABLE incidents
 ADD COLUMN started_after timestamptz,
 ADD COLUMN started_before timestamptz,
 ADD COLUMN resolved_after timestamptz,
 ADD COLUMN resolved_before timestamptz;
