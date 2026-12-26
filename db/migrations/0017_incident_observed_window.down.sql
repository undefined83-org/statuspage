-- Refuse a lossy rollback rather than fabricate an onset or remove history.
DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM incidents WHERE started_at IS NULL) THEN
  RAISE EXCEPTION 'cannot revert 0017: incidents with unknown onset must be retained';
 END IF;
END $$;
ALTER TABLE incidents ALTER COLUMN started_at SET NOT NULL;
