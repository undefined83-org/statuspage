-- 0003_admin_identity.sql — STATUS-4 (4a): admin identity + session revocation.
--
-- GitLab OIDC (STATUS-4 4b) resolves a caller to a stable subject; this table
-- persists admin identities and the GLOBAL admin gate (is_admin). The signed
-- session cookie carries {sub, epoch, exp}; require_admin re-reads this row on
-- EVERY request, so authority is never trusted from the cookie alone:
--
--   * is_admin is re-checked live  → a demoted admin loses access immediately.
--   * session_epoch is the revocation lever → the cookie carries the epoch it
--     was minted under, and any cookie whose epoch != the current row is
--     rejected. Logout / forced-revoke bumps the epoch, killing every
--     outstanding cookie for that user before its exp (HMAC alone has no
--     server-side revocation — this is it).
--
-- Per-page roles (owner/editor/viewer) + the authz-404 matrix land with the
-- page-roles slice; 4a is the global gate only. Forward-only (ADR rule).

CREATE TABLE admin_users (
    user_id       text PRIMARY KEY,            -- GitLab OIDC subject (stable, immutable)
    email         text,
    name          text,
    -- Global admin gate: require_admin returns 403 for an authenticated
    -- non-admin (a valid session below admin), 401 for no/invalid session.
    is_admin      boolean NOT NULL DEFAULT false,
    -- Bumped on logout/revoke; the session cookie's epoch must equal this.
    session_epoch integer NOT NULL DEFAULT 0,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now()
);
