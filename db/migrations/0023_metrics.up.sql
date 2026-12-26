SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE metrics (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    page_id uuid NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
    suffix text NOT NULL DEFAULT '' CHECK (char_length(suffix) <= 20),
    decimal_places smallint NOT NULL DEFAULT 0 CHECK (decimal_places BETWEEN 0 AND 4),
    y_axis_min double precision,
    y_axis_max double precision,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (y_axis_min < y_axis_max),
    UNIQUE (id, page_id)
);

CREATE INDEX metrics_page_id_idx ON metrics (page_id);

CREATE TABLE metric_points (
    metric_id uuid NOT NULL,
    page_id uuid NOT NULL,
    ts timestamptz NOT NULL,
    value double precision NOT NULL,
    PRIMARY KEY (metric_id, ts),
    FOREIGN KEY (metric_id, page_id) REFERENCES metrics (id, page_id) ON DELETE CASCADE
);
