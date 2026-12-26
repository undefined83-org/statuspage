-- Each unordered pair is counted once, in the earlier row's UTC month.
-- Equal states retain their name; mixed states use a sorted state/state label.
-- Three nearby rows are three pairs. Exactly five seconds is excluded.
WITH scheduled AS (
    SELECT id, page_id, subscriber_id, event_id, created_at, state
    FROM notification_outbox
    WHERE kind = 'maintenance_scheduled' AND event_id IS NOT NULL
), pairs AS (
    SELECT to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM') AS month,
           CASE WHEN a.state = b.state THEN a.state
                ELSE least(a.state, b.state) || '/' || greatest(a.state, b.state)
           END AS state,
           a.subscriber_id,
           a.event_id
    FROM scheduled a
    JOIN scheduled b ON b.page_id = a.page_id
                    AND b.subscriber_id = a.subscriber_id
                    AND b.event_id = a.event_id
                    AND (a.created_at, a.id) < (b.created_at, b.id)
                    AND b.created_at < a.created_at + interval '5 seconds'
)
SELECT month, state, count(*) AS doubled_pairs,
       count(DISTINCT subscriber_id) AS distinct_subscribers,
       count(DISTINCT event_id) AS distinct_maintenances
FROM pairs
GROUP BY month, state
ORDER BY month, state;
