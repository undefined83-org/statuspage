-- 0008 — status-page#19: email subscription delivery.
--
-- REVERSIBLE (0008_email_subscriptions.down.sql), to the standard 0006/0007 set.
--
-- Builds on the subscriber schema 0001 already has (`subscribers`,
-- `subscriptions`) instead of replacing it:
--
--   * subscribers gain the lifecycle timestamps double opt-in needs, and an
--     `unsubscribed` state. Tokens stay where 0001 put them: confirm_token_hash
--     and unsubscribe_token_hash hold SHA-256 hashes, never a token.
--   * subscriptions keep their meaning (component_id NULL = the whole page) and
--     gain the page-isolation constraints every other per-page link already has.
--   * notification_outbox is new: one row per subscriber x channel x kind x
--     event. Its unique key is what makes a retry or a re-dispatch send once,
--     and the row itself is the delivery audit (who, what, when, attempts, last
--     error). It never holds an address — the worker reads that from
--     `subscribers` at send time, so an unsubscribe or a correction applies to
--     everything still queued.

-- --- 1. subscribers: the double opt-in lifecycle ---------------------------------
ALTER TABLE subscribers
    -- When the current verification token was issued. The worker derives the
    -- token from it, and the api refuses a token older than its TTL.
    ADD COLUMN confirm_issued_at timestamptz,
    ADD COLUMN verified_at       timestamptz,
    ADD COLUMN unsubscribed_at   timestamptz;

-- Nothing in 0001-0007 could confirm a subscriber, so a `confirmed` row predating
-- this migration was set by hand. Keep it confirmed and date it to its creation,
-- so the invariant below holds for every row.
UPDATE subscribers SET verified_at = created_at WHERE state = 'confirmed';

ALTER TABLE subscribers DROP CONSTRAINT subscribers_state_check;
ALTER TABLE subscribers ADD CONSTRAINT subscribers_state_check
    CHECK (state IN ('pending', 'confirmed', 'unsubscribed'));
-- Only a verified address can be `confirmed`; the worker sends notifications to
-- `confirmed` rows only.
ALTER TABLE subscribers ADD CONSTRAINT subscribers_verified_check
    CHECK (state <> 'confirmed' OR verified_at IS NOT NULL);

-- Composite target for the page-scoped FKs below (the incidents_id_page_key
-- pattern from 0004).
ALTER TABLE subscribers ADD CONSTRAINT subscribers_id_page_key UNIQUE (id, page_id);

-- Token lookups. The api hashes a presented token and looks it up in the column
-- for that purpose only, so a confirm token can never unsubscribe and an
-- unsubscribe token can never confirm.
CREATE INDEX subscribers_confirm_token_idx ON subscribers (confirm_token_hash)
    WHERE confirm_token_hash IS NOT NULL;
CREATE INDEX subscribers_unsubscribe_token_idx ON subscribers (unsubscribe_token_hash)
    WHERE unsubscribe_token_hash IS NOT NULL;

-- --- 2. subscriptions: page isolation ------------------------------------------------
-- 0001 gave subscriptions single-column FKs, so a row could pair a page-A
-- subscriber with a page-B component. Nothing wrote this table before #19, but a
-- hand-made cross-page row would block the constraints below — and is exactly
-- the leak they exist to prevent — so it is recorded in audit_log on its own
-- page and removed rather than carried forward.
INSERT INTO audit_log (page_id, actor, action, entity_type, entity_id, before, after)
SELECT sub.page_id,
       'migration:0008-up',
       'drop_cross_page',
       'subscription',
       sub.id,
       jsonb_build_object('subscriber_id', sub.subscriber_id, 'component_id', sub.component_id),
       NULL
FROM subscriptions sub
LEFT JOIN subscribers s ON s.id = sub.subscriber_id AND s.page_id = sub.page_id
LEFT JOIN components c ON c.id = sub.component_id AND c.page_id = sub.page_id
WHERE s.id IS NULL OR (sub.component_id IS NOT NULL AND c.id IS NULL);

DELETE FROM subscriptions sub
WHERE NOT EXISTS (SELECT 1 FROM subscribers s WHERE s.id = sub.subscriber_id AND s.page_id = sub.page_id)
   OR (sub.component_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM components c WHERE c.id = sub.component_id AND c.page_id = sub.page_id));

-- An exact duplicate preference carries no information the surviving row does
-- not, so duplicates collapse to the earliest row.
DELETE FROM subscriptions sub
USING subscriptions keep
WHERE keep.subscriber_id = sub.subscriber_id
  AND keep.component_id IS NOT DISTINCT FROM sub.component_id
  AND (keep.created_at, keep.id) < (sub.created_at, sub.id);

ALTER TABLE subscriptions
    ADD CONSTRAINT subscriptions_subscriber_page_fkey
        FOREIGN KEY (subscriber_id, page_id) REFERENCES subscribers (id, page_id) ON DELETE CASCADE,
    -- MATCH SIMPLE: a NULL component_id (the whole page) is not checked, a
    -- named component must be on the subscription's own page.
    ADD CONSTRAINT subscriptions_component_page_fkey
        FOREIGN KEY (component_id, page_id) REFERENCES components (id, page_id) ON DELETE CASCADE,
    -- One preference row per (subscriber, component); NULLS NOT DISTINCT makes
    -- "the whole page" a single row too.
    ADD CONSTRAINT subscriptions_subscriber_component_key
        UNIQUE NULLS NOT DISTINCT (subscriber_id, component_id);

-- --- 3. the outbox --------------------------------------------------------------------
CREATE TABLE notification_outbox (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    page_id         uuid NOT NULL REFERENCES pages (id) ON DELETE CASCADE,
    subscriber_id   uuid NOT NULL,
    channel         text NOT NULL DEFAULT 'email' CHECK (channel IN ('email')),
    kind            text NOT NULL CHECK (kind IN (
                        'verify',
                        'incident_created', 'incident_updated', 'incident_resolved',
                        'maintenance_scheduled', 'maintenance_started', 'maintenance_completed')),
    -- Identifies the event within its kind: the incident id for
    -- incident_created, the incident_update id for an update, the maintenance id
    -- for a maintenance transition, the token issue time for a verification.
    event_key       text NOT NULL,
    -- The incident or maintenance the row is about. A bare uuid, like
    -- audit_log.entity_id: deleting the entity must not delete the record that
    -- mail about it was (or was not) sent.
    event_id        uuid,
    -- What the email says, captured when the event happened. Never an address.
    payload         jsonb NOT NULL DEFAULT '{}'::jsonb,
    state           text NOT NULL DEFAULT 'pending'
                    CHECK (state IN ('pending', 'sending', 'sent', 'failed', 'cancelled')),
    attempts        integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    -- Claim lease. A worker that dies mid-send leaves `sending` behind; once the
    -- lease passes another worker reclaims the row.
    locked_until    timestamptz,
    -- REDACTED before it is written: no address, no secret (worker/src/redact.rs).
    last_error      text CHECK (char_length(last_error) <= 1000),
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    sent_at         timestamptz,
    failed_at       timestamptz,
    cancelled_at    timestamptz,
    cancelled_by    text,
    -- The subscriber is on the row's own page — structurally, as everywhere else.
    FOREIGN KEY (subscriber_id, page_id) REFERENCES subscribers (id, page_id) ON DELETE CASCADE,
    -- THE IDEMPOTENCY KEY. Enqueueing an event a second time, from a retried
    -- request or a re-run, conflicts here and inserts nothing.
    CONSTRAINT notification_outbox_dedupe_key UNIQUE (subscriber_id, channel, kind, event_key)
);
CREATE INDEX notification_outbox_due_idx ON notification_outbox (next_attempt_at)
    WHERE state IN ('pending', 'sending');
CREATE INDEX notification_outbox_page_idx ON notification_outbox (page_id, state, created_at DESC);
CREATE INDEX notification_outbox_event_idx ON notification_outbox (event_id)
    WHERE event_id IS NOT NULL;
