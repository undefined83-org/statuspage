-- Calendar history reads and earliest-date lookups must not scan the archive.
CREATE INDEX incidents_history_page_end_idx
  ON incidents (page_id, (coalesce(resolved_at, started_at)))
  WHERE status='resolved' AND withdrawn_at IS NULL;
CREATE INDEX maintenances_history_page_end_idx
  ON maintenances (page_id, scheduled_end)
  WHERE status='completed' AND rrule IS NULL;
CREATE INDEX maintenance_occurrences_page_end_idx
  ON maintenance_occurrences (page_id, ends_at);
