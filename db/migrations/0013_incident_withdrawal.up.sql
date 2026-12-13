-- Withdrawal takes an incident that was never real off the public page without
-- resolving it (which would claim a recovery) or deleting it (which would lose
-- its timeline and audit). The row, its updates and its links all stay.
ALTER TABLE incidents ADD COLUMN withdrawn_at timestamptz;
ALTER TABLE incidents ADD COLUMN withdrawn_by text;
ALTER TABLE incidents ADD COLUMN withdrawn_reason text;
ALTER TABLE incidents ADD CONSTRAINT incidents_withdrawal_complete CHECK (
 (withdrawn_at IS NULL AND withdrawn_by IS NULL AND withdrawn_reason IS NULL)
 OR (withdrawn_at IS NOT NULL AND withdrawn_by IS NOT NULL AND withdrawn_reason IS NOT NULL)
);
