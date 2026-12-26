-- seed.sql — demo monitors for the local `docker compose up` M1 demo.
--
-- Idempotent: keyed on a fixed slug so re-running compose doesn't duplicate.
-- This is NOT the fleet/Kener inventory (that's imported per the parity MR via
-- the admin REST API) — it's a handful of monitors that exercise each probe
-- kind so `up` shows visible, live-updating status immediately:
--   * an HTTP monitor that's up (example.com 200)
--   * a TCP monitor pointed at a closed local port (shows down)
--   * a TLS-expiry monitor (example.com:443)
--   * a DNS monitor (resolves a name)
-- The prober flips each to its real status within its interval; the public page
-- updates over SSE without a reload.

INSERT INTO pages (slug, name, branding)
VALUES ('demo', 'Demo Co', '{"brand":"#2f6fdb"}'::jsonb)
ON CONFLICT (slug) DO NOTHING;

DO $$
DECLARE
    v_page    uuid;
    v_group   uuid;
    v_comp    uuid;
BEGIN
    SELECT id INTO v_page FROM pages WHERE slug = 'demo';

    -- Only seed components/sources once (first run); a re-run is a no-op.
    IF EXISTS (SELECT 1 FROM components WHERE page_id = v_page) THEN
        RETURN;
    END IF;

    INSERT INTO component_groups (page_id, name, position)
    VALUES (v_page, 'Demo Services', 0)
    RETURNING id INTO v_group;

    -- HTTP (up): example.com returns 200.
    INSERT INTO components (page_id, group_id, name, description, position)
    VALUES (v_page, v_group, 'Website', 'Public HTTP endpoint', 0)
    RETURNING id INTO v_comp;
    INSERT INTO status_sources (component_id, page_id, kind, config, interval_seconds)
    VALUES (v_comp, v_page, 'http', '{"url":"https://example.com"}'::jsonb, 30);

    -- TCP (down): nothing listens on 127.0.0.1:9 (discard port, usually closed).
    INSERT INTO components (page_id, group_id, name, description, position)
    VALUES (v_page, v_group, 'Internal Service', 'TCP port check (expected down in demo)', 1)
    RETURNING id INTO v_comp;
    INSERT INTO status_sources (component_id, page_id, kind, config, interval_seconds)
    VALUES (v_comp, v_page, 'tcp', '{"host":"127.0.0.1","port":9}'::jsonb, 30);

    -- TLS-expiry: example.com:443 cert validity.
    INSERT INTO components (page_id, group_id, name, description, position)
    VALUES (v_page, v_group, 'TLS Certificate', 'Cert expiry monitor', 2)
    RETURNING id INTO v_comp;
    INSERT INTO status_sources (component_id, page_id, kind, config, interval_seconds)
    VALUES (v_comp, v_page, 'tls', '{"host":"example.com","port":443}'::jsonb, 300);

    -- DNS: resolve a public name.
    INSERT INTO components (page_id, group_id, name, description, position)
    VALUES (v_page, v_group, 'DNS Resolution', 'A-record resolves', 3)
    RETURNING id INTO v_comp;
    INSERT INTO status_sources (component_id, page_id, kind, config, interval_seconds)
    VALUES (v_comp, v_page, 'dns', '{"host":"example.com"}'::jsonb, 60);
END $$;
