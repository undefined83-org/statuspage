SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE incident_webhooks (
    page_id uuid PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    url text NOT NULL,
    signing_secret text NOT NULL
);

-- Existing rows are email with a subscriber and no webhook receiver. Webhook
-- rows have no subscriber, so the column becomes nullable and the target check
-- replaces the email-only channel check; the new check keeps the email
-- guarantee for every email row.
ALTER TABLE notification_outbox
    ADD COLUMN webhook_id uuid,
    -- squawk-ignore ban-drop-not-null
    ALTER COLUMN subscriber_id DROP NOT NULL,
    -- squawk-ignore ban-drop-constraint
    DROP CONSTRAINT notification_outbox_channel_check,
    ADD CONSTRAINT notification_outbox_target_check CHECK (
        (channel = 'email' AND subscriber_id IS NOT NULL AND webhook_id IS NULL)
        OR (channel = 'webhook' AND subscriber_id IS NULL AND webhook_id IS NOT NULL
            AND kind IN ('incident_created', 'incident_updated', 'incident_resolved'))
    ) NOT VALID;
