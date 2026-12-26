-- Dropping the columns would put withdrawn incidents back on the public page and
-- lose who withdrew them and why, so refuse while any exist.
DO $$
BEGIN
 IF EXISTS (SELECT 1 FROM incidents WHERE withdrawn_at IS NOT NULL) THEN
  RAISE EXCEPTION 'cannot revert 0013: % withdrawn incident(s) would reappear on the public page', (SELECT count(*) FROM incidents WHERE withdrawn_at IS NOT NULL);
 END IF;
END $$;
ALTER TABLE incidents DROP CONSTRAINT incidents_withdrawal_complete;
ALTER TABLE incidents DROP COLUMN withdrawn_reason;
ALTER TABLE incidents DROP COLUMN withdrawn_by;
ALTER TABLE incidents DROP COLUMN withdrawn_at;
