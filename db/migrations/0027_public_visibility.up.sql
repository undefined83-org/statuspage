SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- status-page#62: hide a component or a maintenance from every public view
-- without touching its probes, uptime history, recurrence or occurrences.
-- A constant default is a catalogue-only change: no table rewrite.
ALTER TABLE components ADD COLUMN public_hidden boolean NOT NULL DEFAULT false;
ALTER TABLE maintenances ADD COLUMN public_hidden boolean NOT NULL DEFAULT false;
