// Observed seconds that have already passed (status-page#38), from the stored
// row alone (status-page#40): the vouched time after `now` is [now, vouched_until)
// while every span starts by now (0019). A row with observations after now may
// have a gap after now, so only that row uses the exact 0018 recompute.
export const observedSecondsSoFar=(now:string)=>`CASE
    WHEN last_observed_at>${now}::timestamptz THEN status_page_day_observed_seconds(component_id,day,${now}::timestamptz)
    WHEN vouched_until>${now}::timestamptz THEN greatest(0,floor(observed_seconds-extract(epoch FROM vouched_until-${now}::timestamptz)))::int
    ELSE observed_seconds END`;
// The year lens reads the stored daily rollup only (status-page#40); $5 is now.
export const UPTIME_DAYS=`SELECT component_id,day::text,checks,operational_checks,worst_status,
  first_observed_at,last_observed_at,${observedSecondsSoFar('$5')} AS observed_seconds,
  major_seconds,partial_seconds,degraded_seconds
  FROM component_observation_days d
  WHERE page_id=$1 AND component_id=ANY($2::uuid[]) AND day BETWEEN $3::date AND $4::date`;
