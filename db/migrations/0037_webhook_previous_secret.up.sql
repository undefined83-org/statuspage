SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- status-page#78: when an administrator replaces a receiver's signing secret (same URL),
-- deliveries are signed with both the new and the previous secret until previous_secret_until,
-- so the receiver can switch keys without rejecting deliveries in flight.
ALTER TABLE incident_webhooks
    ADD COLUMN previous_signing_secret text,
    ADD COLUMN previous_secret_until timestamptz;
