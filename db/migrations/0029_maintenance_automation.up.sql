SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- status-page#32: a one-off maintenance can start and complete on its own at
-- scheduled_start and scheduled_end. Rows that exist now keep manual control:
-- an old window left `scheduled` must not be closed with a mail to
-- subscribers. New rows default to automatic.
ALTER TABLE maintenances
    ADD COLUMN auto_start boolean NOT NULL DEFAULT false,
    ADD COLUMN auto_complete boolean NOT NULL DEFAULT false;
ALTER TABLE maintenances
    ALTER COLUMN auto_start SET DEFAULT true,
    ALTER COLUMN auto_complete SET DEFAULT true;

-- The per-minute sweep reads only one-off windows that are still open.
-- squawk-ignore require-concurrent-index-creation -- maintenances holds tens of rows; the lock lasts milliseconds and migrations run in a transaction.
CREATE INDEX maintenances_open_oneoff_idx ON maintenances (scheduled_start)
    WHERE rrule IS NULL AND status IN ('scheduled', 'in_progress', 'verifying');
