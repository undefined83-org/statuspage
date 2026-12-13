-- Imported history is append-only and keyed independently of live observations.
-- This partial index makes retries and concurrent imports safe without affecting the prober.
CREATE UNIQUE INDEX cch_kener_history_source_observed_idx
    ON component_checks_history (source_id, observed_at)
    WHERE detail->>'source' = 'kener-history';

-- Repeated cutover lookups must not scan millions of earlier imported rows.
CREATE INDEX cch_non_kener_history_source_observed_idx
    ON component_checks_history (source_id, observed_at)
    WHERE detail->>'source' IS DISTINCT FROM 'kener-history';
