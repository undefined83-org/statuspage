-- STATUS-7: scriptable API tokens for headless admin actions. Kener v4 could only
-- mint API tokens through its web admin UI on the server box — no headless path —
-- so IAM could not provision a read-only observability token. status-page must
-- not inherit that gap: the `status-admin` CLI mints/lists/revokes these rows via
-- `docker exec`, and the api's bearer gate verifies them.
--
-- The token string is `spat_p_<ident>_<secret>`: `ident` is the public lookup id
-- (stored plaintext, unique), `secret` is a 256-bit CSPRNG value shown ONCE at
-- creation and stored only as its SHA-256 hash. Verification looks up by ident,
-- then constant-time compares SHA-256(presented secret) against secret_hash — so
-- a DB leak never yields a usable token.
--
-- This table is self-auditing (created_by / created_at / revoked_by / revoked_at):
-- audit_log is page-scoped (NOT NULL page_id) and an all-pages token has no single
-- page to attribute, so the token lifecycle lives here. Forward-only (no down).
CREATE TABLE api_tokens (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    ident        text NOT NULL UNIQUE,
    secret_hash  text NOT NULL,
    name         text NOT NULL,
    -- `admin` = full mutation authority on /api/v1 (a scoped, revocable, expiring
    -- replacement for the single STATUS_PAGE_ADMIN_TOKEN env secret). `read` is
    -- reserved for read-only consumers (the IAM observability token); read-only
    -- endpoints land later, so a `read` token is minted/tracked but not yet
    -- accepted by the admin gate.
    scope        text NOT NULL CHECK (scope IN ('read', 'admin')),
    -- NULL = all pages; otherwise the single page this token is scoped to.
    page_id      uuid REFERENCES pages(id) ON DELETE CASCADE,
    created_by   text NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    expires_at   timestamptz,
    revoked_at   timestamptz,
    revoked_by   text,
    last_used_at timestamptz
);

-- Active-token lookups by ident are the hot path (every bearer request that
-- presents a spat_p_ token); the UNIQUE constraint already indexes `ident`.
