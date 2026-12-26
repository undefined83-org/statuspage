-- A historical resolution can be known while the onset is unknown. Never
-- replace that absence with publication time. Existing history is untouched.
ALTER TABLE incidents ALTER COLUMN started_at DROP NOT NULL;
