-- 0001_core.sql — ADR-001 Decision 4 entity model (STATUS-2).
--
-- Every per-page entity carries page_id NOT NULL REFERENCES pages(id)
-- ON DELETE CASCADE from day one — the structural fix for Kener's
-- maintenance-leak bug (CLAUDE.md hard rule 2). Forward-only (ADR rule).
--
-- Status vocabularies are TEXT + CHECK rather than Postgres ENUMs so that
-- forward-only migrations can extend them without ALTER TYPE churn.

CREATE EXTENSION IF NOT EXISTS pgcrypto; -- gen_random_uuid()

CREATE TABLE pages (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    slug       text NOT NULL UNIQUE,
    name       text NOT NULL,
    branding   jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE component_groups (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    page_id    uuid NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    name       text NOT NULL,
    position   integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    -- A group name is unique within its page. This backs resolve_group's
    -- INSERT ... ON CONFLICT (page_id, name) resolve-or-create, so concurrent
    -- component creates naming the same group can't split it into duplicates.
    UNIQUE (page_id, name)
);
CREATE INDEX component_groups_page_idx ON component_groups (page_id, position);

-- Effective component status (the reconciler writes this column).
CREATE TABLE components (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    page_id     uuid NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    group_id    uuid REFERENCES component_groups(id) ON DELETE SET NULL,
    name        text NOT NULL,
    description text,
    status      text NOT NULL DEFAULT 'unknown'
                CHECK (status IN ('operational','degraded','partial_outage','major_outage','maintenance','unknown')),
    -- operator override pins status until cleared (M1 set_component_status).
    status_override      text
                CHECK (status_override IN ('operational','degraded','partial_outage','major_outage','maintenance')),
    position    integer NOT NULL DEFAULT 0,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    -- A component's owning page is fixed at insert. This (id, page_id) key is the
    -- target of status_sources' composite FK, so a source's (component_id, page_id)
    -- must name a real (component, that-component's-page) pair — a source can't
    -- point its component_id at page A while claiming page_id = page B (component_id
    -- and page_id are otherwise independent FKs). Closes the cross-page gap at the
    -- source row, one level above the child-table composite FKs in 0002.
    UNIQUE (id, page_id)
);
CREATE INDEX components_page_idx ON components (page_id, position);
CREATE INDEX components_group_idx ON components (group_id);

CREATE TABLE incidents (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    page_id     uuid NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    title       text NOT NULL,
    status      text NOT NULL DEFAULT 'investigating'
                CHECK (status IN ('investigating','identified','monitoring','resolved')),
    impact      text NOT NULL DEFAULT 'minor'
                CHECK (impact IN ('none','minor','major','critical')),
    started_at  timestamptz NOT NULL DEFAULT now(),
    resolved_at timestamptz,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX incidents_page_idx ON incidents (page_id, started_at DESC);

CREATE TABLE incident_updates (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    page_id     uuid NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    incident_id uuid NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
    status      text NOT NULL
                CHECK (status IN ('investigating','identified','monitoring','resolved')),
    body        text NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX incident_updates_incident_idx ON incident_updates (incident_id, created_at);

CREATE TABLE maintenances (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    page_id         uuid NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    title           text NOT NULL,
    body            text,
    status          text NOT NULL DEFAULT 'scheduled'
                    CHECK (status IN ('scheduled','in_progress','completed')),
    scheduled_start timestamptz NOT NULL,
    scheduled_end   timestamptz NOT NULL,
    created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX maintenances_page_idx ON maintenances (page_id, scheduled_start);

CREATE TABLE subscribers (
    id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    page_id                uuid NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    email                  text NOT NULL,
    state                  text NOT NULL DEFAULT 'pending'
                           CHECK (state IN ('pending','confirmed')),
    confirm_token_hash     text,
    unsubscribe_token_hash text,
    created_at             timestamptz NOT NULL DEFAULT now(),
    UNIQUE (page_id, email)
);

CREATE TABLE subscriptions (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    page_id       uuid NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    subscriber_id uuid NOT NULL REFERENCES subscribers(id) ON DELETE CASCADE,
    -- NULL component_id = subscribe to the whole page.
    component_id  uuid REFERENCES components(id) ON DELETE CASCADE,
    created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX subscriptions_subscriber_idx ON subscriptions (subscriber_id);

-- entity_id is intentionally a bare uuid (no FK): deleting an entity must
-- not delete its audit trail. page_id still cascades (page deletion is the
-- one legitimate erasure of the whole record). ADR-001 Decision 4.
CREATE TABLE audit_log (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    page_id     uuid NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    actor       text NOT NULL,
    action      text NOT NULL,
    entity_type text NOT NULL,
    entity_id   uuid,
    before      jsonb,
    after       jsonb,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_page_idx ON audit_log (page_id, created_at DESC);
