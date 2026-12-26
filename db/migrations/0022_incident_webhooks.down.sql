SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Webhook deliveries have no email equivalent. Preserve the email outbox.
DELETE FROM notification_outbox WHERE channel = 'webhook';

-- squawk-ignore adding-not-nullable-field, ban-drop-constraint -- Only the original, non-null email rows remain.
ALTER TABLE notification_outbox
    ALTER COLUMN subscriber_id SET NOT NULL,
    DROP CONSTRAINT notification_outbox_target_check,
    ADD CONSTRAINT notification_outbox_channel_check CHECK (channel IN ('email')) NOT VALID,
    DROP COLUMN webhook_id;
ALTER TABLE notification_outbox VALIDATE CONSTRAINT notification_outbox_channel_check;

DROP TABLE incident_webhooks;
