-- Audit entries and idempotency snapshots retain recorded bounds.
ALTER TABLE incidents
 DROP COLUMN started_after,
 DROP COLUMN started_before,
 DROP COLUMN resolved_after,
 DROP COLUMN resolved_before;
