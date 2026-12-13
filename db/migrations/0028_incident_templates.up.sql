SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- status-page#32: reusable incident templates. Creating an incident from a
-- template copies its title, first update, status, impact and components; the
-- incident keeps no link to the template.
CREATE TABLE incident_templates (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    page_id    uuid NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    name       text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
    title      text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 300),
    body       text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 16000),
    status     text NOT NULL DEFAULT 'investigating'
               CHECK (status IN ('investigating','identified','monitoring','resolved')),
    impact     text NOT NULL DEFAULT 'minor'
               CHECK (impact IN ('none','minor','major','critical')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (page_id, name),
    UNIQUE (id, page_id)
);

-- A deleted component drops out of every template instead of blocking the
-- delete. A NULL status links the component without changing its status.
CREATE TABLE incident_template_components (
    template_id  uuid NOT NULL,
    page_id      uuid NOT NULL,
    component_id uuid NOT NULL,
    status       text CHECK (status IN ('operational','degraded','partial_outage','major_outage','maintenance')),
    PRIMARY KEY (template_id, component_id),
    FOREIGN KEY (template_id, page_id) REFERENCES incident_templates(id, page_id) ON DELETE CASCADE,
    FOREIGN KEY (component_id, page_id) REFERENCES components(id, page_id) ON DELETE CASCADE
);
CREATE INDEX incident_template_components_component_idx ON incident_template_components (component_id);
