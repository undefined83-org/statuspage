-- Restores the exact 0016 wrapper; lossless, the column is derived.
CREATE OR REPLACE FUNCTION status_page_rebuild_observation_day(p_component uuid,p_day date)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM status_page_rebuild_observation_day_counts(p_component,p_day);
  UPDATE component_observation_days d SET major_seconds=t.major_seconds,
    partial_seconds=t.partial_seconds,degraded_seconds=t.degraded_seconds
  FROM status_page_day_durations(p_component,p_day) t
  WHERE d.component_id=p_component AND d.day=p_day;
END
$$;
DROP FUNCTION status_page_day_vouched_until(uuid,date);
ALTER TABLE component_observation_days DROP COLUMN vouched_until;
