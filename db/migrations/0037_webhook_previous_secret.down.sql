SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE incident_webhooks
    DROP COLUMN IF EXISTS previous_secret_until,
    DROP COLUMN IF EXISTS previous_signing_secret;
