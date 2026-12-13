-- Archive 0010-only metadata in the native page-scoped audit trail before
-- reverting. No incident, update or pre-existing audit row is deleted.
-- Scope/reporter metadata contains no token secret or hash. The reporter-page
-- constraint makes every row archived here attributable to its own page.
INSERT INTO audit_log(page_id,actor,action,entity_type,entity_id,before,after)
 SELECT page_id,'migration:0010-down','archive_metadata','api_token',id,
        jsonb_build_object('scope',scope,'reporter',reporter),
        jsonb_build_object('scope',CASE WHEN scope='incident:write' THEN 'read' ELSE scope END)
 FROM api_tokens WHERE scope='incident:write' OR reporter IS NOT NULL;
INSERT INTO audit_log(page_id,actor,action,entity_type,entity_id,before)
 SELECT page_id,'migration:0010-down','archive_metadata','incident',id,
        jsonb_build_object('updated_at',updated_at,'reporter',reporter)
 FROM incidents;
INSERT INTO audit_log(page_id,actor,action,entity_type,entity_id,before)
 SELECT page_id,'migration:0010-down','archive_metadata','incident_update',id,
        jsonb_build_object('reporter',reporter)
 FROM incident_updates WHERE reporter IS NOT NULL AND reporter <> 'null'::jsonb;
INSERT INTO audit_log(page_id,actor,action,entity_type,entity_id,before)
 SELECT page_id,'migration:0010-down','archive_metadata','incident_api_idempotency',token_id,to_jsonb(i)
 FROM incident_api_idempotency i;
-- Revoke downgraded credentials rather than silently retaining write authority.
UPDATE api_tokens SET scope='read',revoked_at=coalesce(revoked_at,now()),
 revoked_by=coalesce(revoked_by,'migration:0010-down') WHERE scope='incident:write';
DROP TRIGGER incident_v1_components ON incident_components;
DROP TRIGGER incident_v1_timeline ON incident_updates;
DROP TRIGGER incident_v1_touch ON incidents;
DROP FUNCTION incident_v1_child_touch();
DROP FUNCTION incident_v1_touch();
DROP TABLE incident_api_idempotency;
DROP INDEX incidents_v1_page_order;
DROP INDEX maintenances_v1_page_order;
ALTER TABLE incidents DROP COLUMN updated_at, DROP COLUMN reporter;
ALTER TABLE incident_updates DROP COLUMN reporter;
ALTER TABLE api_tokens DROP CONSTRAINT api_tokens_incident_write_page,
 DROP CONSTRAINT api_tokens_reporter_page, DROP CONSTRAINT api_tokens_scope_check, DROP COLUMN reporter;
ALTER TABLE api_tokens ADD CONSTRAINT api_tokens_scope_check CHECK(scope IN ('read','admin'));
