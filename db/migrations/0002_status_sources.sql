-- 0002_status_sources.sql — M1 status-detection pipeline (P1 + P2).
--
-- The source-agnostic spine: a component's status is derived from one or more
-- status_sources; each writes CheckResult rows into component_checks_history;
-- a reconciler computes the effective components.status from history + override.
-- self-probe is the first (M1) source kind behind this shape; P4 adds
-- prometheus-pull / webhook-push to the same tables (ROADMAP §3).

-- Per-component source config. `config` jsonb is kind-specific (e.g. an http
-- source carries {url, method, expect_status, body_contains}).
CREATE TABLE status_sources (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    component_id     uuid NOT NULL,
    -- page_id keeps its own FK to pages so it's always a real page; the composite
    -- FK below additionally pins it to the component's OWN page.
    page_id          uuid NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    kind             text NOT NULL CHECK (kind IN ('http','tcp','tls','dns')),
    config           jsonb NOT NULL DEFAULT '{}'::jsonb,
    interval_seconds integer NOT NULL DEFAULT 60 CHECK (interval_seconds >= 5),
    timeout_ms       integer NOT NULL DEFAULT 5000 CHECK (timeout_ms >= 100),
    enabled          boolean NOT NULL DEFAULT true,
    priority         integer NOT NULL DEFAULT 0,
    -- scheduler tick enqueues a check when enabled and next_due_at <= now().
    next_due_at      timestamptz NOT NULL DEFAULT now(),
    created_at       timestamptz NOT NULL DEFAULT now(),
    -- Composite FK (not a plain component_id FK): a source's (component_id, page_id)
    -- must be a real (component, that-component's-page) pair in `components`. Since
    -- component_id and page_id would otherwise be independent FKs, this is what
    -- stops a source whose component lives on page A from claiming page_id = page B
    -- — the cross-page gap the child-table composite FKs alone couldn't close.
    -- Cascades when the component (and thus the row's page) is deleted.
    FOREIGN KEY (component_id, page_id)
        REFERENCES components (id, page_id) ON DELETE CASCADE,
    -- The owning (component, page) is fixed at insert and never reassigned. This
    -- composite key is the target of the child tables' composite FKs below, so a
    -- check / history row cannot carry a (source_id, component_id, page_id)
    -- triple where the source actually belongs to a different component or page
    -- (the reconciler's worst-of trusts these denormalized ids — see reconcile.rs).
    UNIQUE (id, component_id, page_id)
);
CREATE INDEX status_sources_due_idx ON status_sources (next_due_at) WHERE enabled;
CREATE INDEX status_sources_component_idx ON status_sources (component_id);

-- Due-work queue. Rows are inserted by the scheduler tick (advisory-locked so
-- exactly one replica enqueues) and drained by prober replicas via
-- SELECT ... FOR UPDATE SKIP LOCKED — HA-safe with 1 or N probers (ROADMAP D3).
CREATE TABLE component_checks (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    source_id    uuid NOT NULL,
    component_id uuid NOT NULL REFERENCES components(id) ON DELETE CASCADE,
    page_id      uuid NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    due_at       timestamptz NOT NULL DEFAULT now(),
    claimed_at   timestamptz,
    created_at   timestamptz NOT NULL DEFAULT now(),
    -- Composite FK (not a plain source_id FK): the triple must match the source's
    -- own (component_id, page_id), so due-work can't be enqueued against a source
    -- under the wrong component/page. Cascades when the source is deleted.
    FOREIGN KEY (source_id, component_id, page_id)
        REFERENCES status_sources (id, component_id, page_id) ON DELETE CASCADE
);
-- The claim query filters on (claimed_at IS NULL AND due_at <= now()) ORDER BY due_at.
CREATE INDEX component_checks_claimable_idx ON component_checks (due_at) WHERE claimed_at IS NULL;
-- One pending (unclaimed) check per source — the scheduler must not pile up
-- duplicate due-work for a source that hasn't been probed yet.
CREATE UNIQUE INDEX component_checks_one_pending_per_source
    ON component_checks (source_id) WHERE claimed_at IS NULL;

-- Append-only CheckResult history; the basis for uptime % over a window.
CREATE TABLE component_checks_history (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    source_id    uuid NOT NULL,
    component_id uuid NOT NULL REFERENCES components(id) ON DELETE CASCADE,
    page_id      uuid NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    status       text NOT NULL
                 CHECK (status IN ('operational','degraded','partial_outage','major_outage','maintenance')),
    latency_ms   integer,
    observed_at  timestamptz NOT NULL DEFAULT now(),
    detail       jsonb,
    -- Composite FK so a history row's (component_id, page_id) is guaranteed to be
    -- the source's own owner. The reconciler's worst-of (reconcile.rs) filters
    -- history by component_id and rolls up per source_id; without this a stale or
    -- malformed row pointing at another component's source could move this
    -- component's effective status.
    FOREIGN KEY (source_id, component_id, page_id)
        REFERENCES status_sources (id, component_id, page_id) ON DELETE CASCADE
);
-- uptime window queries scan by (component_id, observed_at).
CREATE INDEX cch_component_observed_idx ON component_checks_history (component_id, observed_at DESC);
CREATE INDEX cch_source_observed_idx ON component_checks_history (source_id, observed_at DESC);
