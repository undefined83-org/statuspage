-- Incident API v1 metadata. Native incidents, updates, links and audit remain authoritative.
ALTER TABLE api_tokens DROP CONSTRAINT api_tokens_scope_check;
ALTER TABLE api_tokens ADD CONSTRAINT api_tokens_scope_check CHECK(scope IN ('read','admin','incident:write'));
ALTER TABLE api_tokens ADD CONSTRAINT api_tokens_incident_write_page CHECK(scope <> 'incident:write' OR page_id IS NOT NULL);
ALTER TABLE api_tokens ADD COLUMN reporter jsonb CHECK(reporter IS NULL OR (jsonb_typeof(reporter)='object' AND jsonb_typeof(reporter->'agentId')='string' AND jsonb_typeof(reporter->'name')='string' AND reporter ? 'agentId' AND reporter ? 'name'));
ALTER TABLE api_tokens ADD CONSTRAINT api_tokens_reporter_page CHECK(reporter IS NULL OR page_id IS NOT NULL);
ALTER TABLE incidents ADD COLUMN reporter jsonb;
ALTER TABLE incident_updates ADD COLUMN reporter jsonb;
ALTER TABLE incidents ADD COLUMN updated_at timestamptz;
UPDATE incidents i SET updated_at=greatest(i.created_at,(SELECT max(created_at) FROM incident_updates WHERE incident_id=i.id AND page_id=i.page_id));
ALTER TABLE incidents ALTER COLUMN updated_at SET DEFAULT now(), ALTER COLUMN updated_at SET NOT NULL;
CREATE INDEX incidents_v1_page_order ON incidents(page_id,created_at DESC,id DESC);
CREATE INDEX maintenances_v1_page_order ON maintenances(page_id,created_at DESC,id DESC);
CREATE TABLE incident_api_idempotency (
 token_id uuid NOT NULL REFERENCES api_tokens(id) ON DELETE CASCADE,
 page_id uuid NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
 key text NOT NULL CHECK(key ~ '^[A-Za-z0-9_-]{1,128}$'),
 digest text NOT NULL,
 status integer NOT NULL,
 response jsonb NOT NULL,
 location text NOT NULL,
 committed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(token_id,page_id,key)
);
CREATE INDEX incident_api_idempotency_expiry ON incident_api_idempotency(committed_at);
-- All paths, including legacy admin SQL and imports, advance modification time.
CREATE FUNCTION incident_v1_touch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 NEW.updated_at=greatest(clock_timestamp(),OLD.updated_at+interval '1 microsecond');
 RETURN NEW;
END $$;
CREATE TRIGGER incident_v1_touch BEFORE UPDATE ON incidents FOR EACH ROW EXECUTE FUNCTION incident_v1_touch();
CREATE FUNCTION incident_v1_child_touch() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target uuid; target_page uuid;
BEGIN
 IF TG_OP='DELETE' THEN target=OLD.incident_id; target_page=OLD.page_id;
 ELSE target=NEW.incident_id; target_page=NEW.page_id; END IF;
 UPDATE incidents SET updated_at=clock_timestamp() WHERE id=target AND page_id=target_page;
 RETURN NULL;
END $$;
CREATE TRIGGER incident_v1_timeline AFTER INSERT OR UPDATE OR DELETE ON incident_updates FOR EACH ROW EXECUTE FUNCTION incident_v1_child_touch();
CREATE TRIGGER incident_v1_components AFTER INSERT OR UPDATE OR DELETE ON incident_components FOR EACH ROW EXECUTE FUNCTION incident_v1_child_touch();
