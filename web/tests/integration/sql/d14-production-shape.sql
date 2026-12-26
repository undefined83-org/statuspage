-- Aggregate counts only. Unused dimensions are NULL.
SELECT 'subscribers' AS measure, state, NULL::text AS kind,
       NULL::text AS status, count(*) AS count
FROM subscribers
GROUP BY state
UNION ALL
SELECT 'outbox', state, kind, NULL::text, count(*)
FROM notification_outbox
GROUP BY state, kind
UNION ALL
SELECT 'recurring_series', NULL::text, NULL::text, status, count(*)
FROM maintenances
WHERE rrule IS NOT NULL
GROUP BY status
UNION ALL
SELECT 'confirmed_with_subscription', NULL::text, NULL::text, NULL::text, count(*)
FROM subscribers s
WHERE s.state = 'confirmed'
  AND EXISTS (
      SELECT 1 FROM subscriptions sub
      WHERE sub.subscriber_id = s.id AND sub.page_id = s.page_id
  )
ORDER BY measure, state, kind, status;
