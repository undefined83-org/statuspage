-- PROVENANCE AND VERIFICATION (added by @frontend on commit)
--
-- This is @qa's file as they published it, unmodified below this header.
--
-- @backend independently assembled a version from @qa's notes and supplied a
-- real fix -- `\if` takes the REST OF THE LINE as its expression, so a
-- trailing comment makes it a non-boolean: every block skipped, and psql STILL
-- EXITS 0 because ON_ERROR_STOP governs SQL errors, not \if expression errors.
-- That defect was in the transcription into the notes, not in this file, which
-- already has bare `\if` lines.
--
-- @backend also reconstructed the three s4_past_* blocks believing they were
-- missing. They were not, and their text differs from @qa's -- different
-- titles, bodies and window offsets. @backend offered to defer; @qa authored
-- the library; @qa's text is what is here.
--
-- Executed by @frontend against an independent database (repo migrations +
-- db/seed.sql, PostgreSQL 16). S3+S4+S5+S6 measured
-- `major_outage 1 2 1 360 97.78`, matching both @qa's and @backend's separately
-- measured tables. Three databases, three people, one set of numbers.
--
-- ===========================================================================

-- Status Page before-arm: state library.  QA, baseline f0433e08.
-- Each block is idempotent: it CLEARS the state it owns, then sets it.
-- Usage:  psql "$DATABASE_URL" -v state=S1 -f states.sql
\set ON_ERROR_STOP on

-- ---------------------------------------------------------------- reset
DELETE FROM incident_updates;
DELETE FROM incidents;
DELETE FROM maintenances;
DELETE FROM component_checks_history;
UPDATE components SET status = 'unknown', status_override = NULL;
UPDATE pages SET branding = '{"brand":"#2f6fdb"}'::jsonb;

-- S0 = the reset above: seeded, never observed.  Nothing more to do.

-- ------------------------------------------------- S1: all observed OK
\if :{?s1}
INSERT INTO component_checks_history (source_id, component_id, page_id, status, latency_ms, observed_at)
SELECT s.id, c.id, c.page_id, 'operational', 42, now() - interval '30 seconds'
FROM components c JOIN status_sources s ON s.component_id = c.id;
UPDATE components SET status = 'operational';
\endif

-- --------------------------------- S2: observed, mixed severities
\if :{?s2}
INSERT INTO component_checks_history (source_id, component_id, page_id, status, latency_ms, observed_at)
SELECT s.id, c.id, c.page_id,
       CASE c.name WHEN 'Website' THEN 'major_outage'
                   WHEN 'DNS Resolution' THEN 'degraded'
                   ELSE 'operational' END,
       99, now() - interval '30 seconds'
FROM components c JOIN status_sources s ON s.component_id = c.id;
UPDATE components SET status = CASE name WHEN 'Website' THEN 'major_outage'
                                         WHEN 'DNS Resolution' THEN 'degraded'
                                         ELSE 'operational' END;
\endif

-- --------------------------- S3: active incident with two updates
\if :{?s3}
INSERT INTO component_checks_history (source_id, component_id, page_id, status, latency_ms, observed_at)
SELECT s.id, c.id, c.page_id,
       CASE c.name WHEN 'Website' THEN 'major_outage' ELSE 'operational' END,
       99, now() - interval '30 seconds'
FROM components c JOIN status_sources s ON s.component_id = c.id;
UPDATE components SET status = CASE name WHEN 'Website' THEN 'major_outage' ELSE 'operational' END;
-- status-page#20: the incident -> component edge is a set (incident_components),
-- no longer incidents.component_id.
WITH p AS (SELECT id FROM pages WHERE slug='demo'),
     w AS (SELECT id FROM components WHERE name='Website'),
     i AS (
  INSERT INTO incidents (id, page_id, title, status, impact, started_at, created_at)
  SELECT gen_random_uuid(), p.id, 'Elevated error rates on the public website',
         'identified', 'major', now() - interval '2 hours', now() - interval '2 hours'
  FROM p RETURNING id, page_id),
     l AS (
  INSERT INTO incident_components (incident_id, component_id, page_id)
  SELECT i.id, w.id, i.page_id FROM i, w)
INSERT INTO incident_updates (id, page_id, incident_id, status, body, created_at)
SELECT gen_random_uuid(), i.page_id, i.id, u.status, u.body, now() - u.ago
FROM i, (VALUES
  ('investigating','We are investigating elevated 5xx responses.', interval '2 hours'),
  ('identified','A bad deploy is the cause. Rolling back now.', interval '45 minutes')
) AS u(status, body, ago);
\endif

-- --------------------------------------- S4: scheduled maintenance
\if :{?s4}
INSERT INTO maintenances (id, page_id, title, body, status, scheduled_start, scheduled_end, created_at)
SELECT gen_random_uuid(), id, 'Database failover rehearsal',
       'A short read-only window is expected.', 'scheduled',
       now() + interval '3 days', now() + interval '3 days 2 hours', now()
FROM pages WHERE slug='demo';
\endif

-- ------------------------------------------ S5: resolved (past) incident
\if :{?s5}
-- TWO past incidents, deliberately. With one, "the FIRST renders closed" and
-- "ALL render closed" are the same observation, and @product-lead's criterion is
-- specifically about the first. `render.rs` hardcodes `open: false`, so neither
-- may carry `open` on first load; the open state is interaction-only.
WITH p AS (SELECT id FROM pages WHERE slug='demo'),
     i AS (
  INSERT INTO incidents (id, page_id, title, status, impact, started_at, resolved_at, created_at)
  SELECT gen_random_uuid(), p.id, t.title, 'resolved', t.impact,
         now() - t.ago, now() - t.ago + interval '40 minutes', now() - t.ago
  FROM p, (VALUES
    ('Brief DNS resolution failures', 'minor',  interval '6 days'),
    ('Older TLS renewal delay',       'minor',  interval '20 days')
  ) AS t(title, impact, ago) RETURNING id, page_id)
INSERT INTO incident_updates (id, page_id, incident_id, status, body, created_at)
SELECT gen_random_uuid(), i.page_id, i.id, 'resolved', 'Resolved: recovered.', now()
FROM i;
\endif

-- ---------------------------------------------- theme overrides
\if :{?dark_true}
UPDATE pages SET branding = branding || '{"dark":true}'::jsonb;
\endif
\if :{?dark_false}
UPDATE pages SET branding = branding || '{"dark":false}'::jsonb;
\endif

-- ------------------------------------------------ S6: 90-day uptime depth
-- `uptime_fraction` reads component_checks_history over a 90-day window and
-- returns None when the window is empty (rendered "—"). The seed has no depth,
-- so the uptime surface is INVISIBLE without this. One observation per component
-- per day for 90 days; 'Website' takes two bad days so its percentage is not
-- 100% and the number is falsifiable.
\if :{?s6}
-- OWNS component_checks_history: clears it first. Without this, composing with a
-- block that also writes history (s1/s2/s3) leaves extra rows in the window and
-- the percentage moves — s3+s6 gave 88/91 = 96.70% instead of 88/90 = 97.78%,
-- silently failing the pinned number. Found by @backend cross-checking the
-- fixture against the server-side arithmetic.
DELETE FROM component_checks_history;
INSERT INTO component_checks_history (source_id, component_id, page_id, status, latency_ms, observed_at)
SELECT s.id, c.id, c.page_id,
       CASE WHEN c.name = 'Website' AND d IN (12, 40) THEN 'major_outage' ELSE 'operational' END,
       35, now() - (d || ' days')::interval
FROM components c
JOIN status_sources s ON s.component_id = c.id
CROSS JOIN generate_series(0, 89) AS d;
-- ONLY the components no earlier block has decided. A blanket
-- `SET status='operational'` overwrote s3's outage, producing a page that
-- rendered 8 incident elements under the banner "All Systems Operational".
UPDATE components SET status = 'operational' WHERE status = 'unknown';
\endif

-- ------------------------------------- maintenance INCLUSION cases
-- The criterion names four; S4 above is only the first. Inclusion is
-- window+status filtered even though the DISPLAYED status is the operator's.
\if :{?s4_past_scheduled}
INSERT INTO maintenances (id, page_id, title, body, status, scheduled_start, scheduled_end, created_at)
SELECT gen_random_uuid(), id, 'Past window, still scheduled', NULL, 'scheduled',
       now() - interval '5 days', now() - interval '5 days' + interval '1 hour', now()
FROM pages WHERE slug='demo';
\endif
\if :{?s4_past_completed}
INSERT INTO maintenances (id, page_id, title, body, status, scheduled_start, scheduled_end, created_at)
SELECT gen_random_uuid(), id, 'Past window, completed', NULL, 'completed',
       now() - interval '5 days', now() - interval '5 days' + interval '1 hour', now()
FROM pages WHERE slug='demo';
\endif
\if :{?s4_past_inprogress}
INSERT INTO maintenances (id, page_id, title, body, status, scheduled_start, scheduled_end, created_at)
SELECT gen_random_uuid(), id, 'Past window, in progress', NULL, 'in_progress',
       now() - interval '5 days', now() - interval '5 days' + interval '1 hour', now()
FROM pages WHERE slug='demo';
\endif