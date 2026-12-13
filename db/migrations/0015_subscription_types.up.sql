-- Each preference and recorded notice belongs to a page. Existing preferences stay intact.
ALTER TABLE subscribers ADD COLUMN pending_subscription jsonb;
CREATE TABLE incident_subscriptions (
 page_id uuid NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
 subscriber_id uuid NOT NULL,
 incident_id uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 ended_at timestamptz,
 PRIMARY KEY(subscriber_id,incident_id),
 FOREIGN KEY(subscriber_id,page_id) REFERENCES subscribers(id,page_id) ON DELETE CASCADE,
 FOREIGN KEY(incident_id,page_id) REFERENCES incidents(id,page_id) ON DELETE CASCADE
);
CREATE INDEX incident_subscriptions_event_idx ON incident_subscriptions(page_id,incident_id);
-- A notice is recorded even when there are no subscribers. No addresses or mail bodies.
CREATE TABLE notification_events (
 page_id uuid NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
 kind text NOT NULL CHECK(kind IN ('incident_created','incident_updated','incident_resolved','maintenance_scheduled','maintenance_started','maintenance_completed')),
 event_key text NOT NULL,
 event_id uuid NOT NULL,
 component_ids uuid[] NOT NULL DEFAULT '{}',
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(page_id,kind,event_key)
);
CREATE INDEX incident_updates_forecast_idx ON incident_updates(page_id,created_at);
CREATE INDEX incidents_forecast_idx ON incidents(page_id,created_at);
CREATE INDEX notification_events_window_idx ON notification_events(page_id,created_at);
-- Backfill recorded incidents/timelines, counting the opening update once.
INSERT INTO notification_events(page_id,kind,event_key,event_id,component_ids,created_at)
 SELECT i.page_id,'incident_created',i.id::text,i.id,
 ARRAY(SELECT component_id FROM incident_components WHERE incident_id=i.id AND page_id=i.page_id),i.created_at
 FROM incidents i WHERE i.withdrawn_at IS NULL;
INSERT INTO notification_events(page_id,kind,event_key,event_id,component_ids,created_at)
 SELECT u.page_id,CASE WHEN u.status='resolved' THEN 'incident_resolved' ELSE 'incident_updated' END,u.id::text,u.incident_id,
 ARRAY(SELECT component_id FROM incident_components WHERE incident_id=u.incident_id AND page_id=u.page_id),u.created_at
 FROM (SELECT *,row_number() OVER(PARTITION BY incident_id ORDER BY created_at,id) AS ordinal FROM incident_updates) u
 JOIN incidents i ON i.id=u.incident_id AND i.page_id=u.page_id
 WHERE u.ordinal>1 AND i.withdrawn_at IS NULL;
-- Old mail records preserve real maintenance notices, including schedule changes.
INSERT INTO notification_events(page_id,kind,event_key,event_id,component_ids,created_at)
 SELECT DISTINCT ON(o.page_id,o.kind,o.event_key) o.page_id,o.kind,o.event_key,o.event_id,
 ARRAY(SELECT component_id FROM maintenance_components WHERE maintenance_id=o.event_id AND page_id=o.page_id),o.created_at
 FROM notification_outbox o WHERE o.kind LIKE 'maintenance_%' AND o.event_id IS NOT NULL
 ORDER BY o.page_id,o.kind,o.event_key,o.created_at;
-- A maintenance announcement exists even when no address was subscribed yet.
INSERT INTO notification_events(page_id,kind,event_key,event_id,component_ids,created_at)
 SELECT m.page_id,'maintenance_scheduled',m.id::text,m.id,
 ARRAY(SELECT component_id FROM maintenance_components WHERE maintenance_id=m.id AND page_id=m.page_id),m.created_at
 FROM maintenances m ON CONFLICT DO NOTHING;
