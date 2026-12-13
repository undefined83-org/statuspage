-- record() inserts actor, action, entity_type and entity_id; created_at defaults
-- to now(). Count unordered update pairs in the earlier row's UTC month.
-- This measures proximity, not proof that transactions overlapped.
WITH updates AS (
    SELECT id, page_id, entity_id, actor, created_at,
           to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM') AS month
    FROM audit_log
    WHERE entity_type = 'maintenance' AND action = 'update'
), monthly AS (
    SELECT month, count(*) AS total_updates, count(DISTINCT actor) AS distinct_actors
    FROM updates
    GROUP BY month
), near_pairs AS (
    SELECT a.month, count(*) AS update_pairs
    FROM updates a
    JOIN updates b ON b.page_id = a.page_id
                  AND b.entity_id = a.entity_id
                  AND (a.created_at, a.id) < (b.created_at, b.id)
                  AND b.created_at < a.created_at + interval '1 second'
    GROUP BY a.month
)
SELECT m.month, coalesce(o.update_pairs, 0::bigint) AS update_pairs,
       m.total_updates, m.distinct_actors
FROM monthly m
LEFT JOIN near_pairs o USING (month)
ORDER BY m.month;
