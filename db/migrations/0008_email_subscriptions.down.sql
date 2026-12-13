-- 0008 down — restore the 0007 schema exactly (names included), so a pre-#19
-- image runs against the result.
--
-- The 0007 schema cannot hold two things 0008 can. Neither goes silently: each
-- is written to audit_log on its own page first (actor `migration:0008-down`).
-- No address is copied into audit_log.
--
--   1. The outbox (pending and sent mail alike). Its per-page counts by state
--      are recorded; the rows go. A pre-#19 image has no worker, so nothing
--      queued could be sent anyway.
--   2. `unsubscribed` subscribers. 0007 has no such state, and mapping them to
--      `pending` or `confirmed` would re-subscribe someone who opted out. They
--      are deleted (their preferences cascade), which is the opt-out honoured.
--
-- Pending and confirmed subscribers and their preferences are kept as they are.

-- --- 1. the outbox ---------------------------------------------------------------------
INSERT INTO audit_log (page_id, actor, action, entity_type, entity_id, before, after)
SELECT page_id,
       'migration:0008-down',
       'drop_outbox',
       'notification_outbox',
       NULL,
       jsonb_object_agg(state, n ORDER BY state),
       NULL
FROM (SELECT page_id, state, count(*) AS n FROM notification_outbox GROUP BY page_id, state) counts
GROUP BY page_id;

DROP TABLE notification_outbox;

-- --- 2. subscriptions ------------------------------------------------------------------
ALTER TABLE subscriptions
    DROP CONSTRAINT subscriptions_subscriber_component_key,
    DROP CONSTRAINT subscriptions_component_page_fkey,
    DROP CONSTRAINT subscriptions_subscriber_page_fkey;

-- --- 3. subscribers --------------------------------------------------------------------
INSERT INTO audit_log (page_id, actor, action, entity_type, entity_id, before, after)
SELECT page_id,
       'migration:0008-down',
       'drop_unsubscribed',
       'subscriber',
       id,
       jsonb_build_object('state', state, 'unsubscribed_at', unsubscribed_at),
       NULL
FROM subscribers
WHERE state = 'unsubscribed';

DELETE FROM subscribers WHERE state = 'unsubscribed';

DROP INDEX subscribers_unsubscribe_token_idx;
DROP INDEX subscribers_confirm_token_idx;
ALTER TABLE subscribers DROP CONSTRAINT subscribers_id_page_key;
ALTER TABLE subscribers DROP CONSTRAINT subscribers_verified_check;
ALTER TABLE subscribers DROP CONSTRAINT subscribers_state_check;
ALTER TABLE subscribers ADD CONSTRAINT subscribers_state_check
    CHECK (state IN ('pending', 'confirmed'));
ALTER TABLE subscribers
    DROP COLUMN unsubscribed_at,
    DROP COLUMN verified_at,
    DROP COLUMN confirm_issued_at;
