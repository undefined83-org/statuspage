SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';
-- Keep ownership history intact even if the owner role has been transferred.
LOCK TABLE first_pages IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM first_pages) THEN
    RAISE EXCEPTION 'Cannot revert 0035 while self-service pages exist. Roll back the application only.';
  END IF;
END $$;
DROP TABLE first_pages;
