-- 0003: identity, sessions and publication status (ADR-0008).
--
-- * users / user_identities: accounts identified by the provider's stable
--   subject (Google `sub`), never by email; role `user` or `admin`.
-- * sessions: the application's own server-side sessions; only a SHA-256 hash
--   of the cookie token is stored; 7-day expiry; immediate revocation.
-- * oidc_login_transactions: single-use sign-in transactions (state hash,
--   nonce, PKCE verifier, return path), valid for 10 minutes.
-- * auth_rate_limits: fixed-window counters per bucket and hashed key (e.g. IP).
-- * audit_log: security-relevant events; rows cannot be updated.
-- * works.publication_status: every existing work (all IMSLP) becomes
--   'published'; no other column of works is touched.
-- * The last active admin cannot be demoted, disabled or deleted (trigger).
--
-- Secrets are never stored in clear text: tokens and states are hashes.
-- The runner executes this file in one transaction.

-- ---------- users ----------

CREATE TABLE users (
    id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    display_name   TEXT NOT NULL CHECK (btrim(display_name) <> '' AND length(display_name) <= 100),
    email          TEXT CHECK (email IS NULL OR (length(email) <= 320 AND email LIKE '%@%')),
    role           TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
    status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'deleted')),
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_login_at  TIMESTAMPTZ,
    deleted_at     TIMESTAMPTZ,
    CHECK ((status = 'deleted') = (deleted_at IS NOT NULL))
);

CREATE INDEX users_active_admins_idx ON users (id) WHERE role = 'admin' AND status = 'active';

-- ---------- external identities ----------

CREATE TABLE user_identities (
    id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id       BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider      TEXT NOT NULL CHECK (provider ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(provider) <= 50),
    subject       TEXT NOT NULL CHECK (length(subject) BETWEEN 1 AND 255),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_used_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT user_identities_provider_subject_key UNIQUE (provider, subject)
);

CREATE INDEX user_identities_user_id_idx ON user_identities (user_id);

-- ---------- sessions ----------

CREATE TABLE sessions (
    id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    token_hash      BYTEA NOT NULL CHECK (octet_length(token_hash) = 32),
    user_id         BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at      TIMESTAMPTZ NOT NULL,
    revoked_at      TIMESTAMPTZ,
    revoked_reason  TEXT CHECK (revoked_reason IS NULL OR length(revoked_reason) <= 100),
    CONSTRAINT sessions_token_hash_key UNIQUE (token_hash),
    CHECK (expires_at > created_at),
    CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL))
);

CREATE INDEX sessions_user_active_idx ON sessions (user_id) WHERE revoked_at IS NULL;
CREATE INDEX sessions_expires_at_idx ON sessions (expires_at);

-- ---------- sign-in transactions ----------

CREATE TABLE oidc_login_transactions (
    id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider       TEXT NOT NULL CHECK (provider ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
    state_hash     BYTEA NOT NULL CHECK (octet_length(state_hash) = 32),
    nonce          TEXT NOT NULL CHECK (length(nonce) BETWEEN 16 AND 256),
    code_verifier  TEXT NOT NULL CHECK (length(code_verifier) BETWEEN 43 AND 128),
    -- A relative path in this application: one leading '/', not '//' or '/\'.
    return_to      TEXT NOT NULL CHECK (return_to ~ '^/([^/\\]|$)' AND length(return_to) <= 2000),
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at     TIMESTAMPTZ NOT NULL,
    consumed_at    TIMESTAMPTZ,
    CONSTRAINT oidc_login_transactions_state_hash_key UNIQUE (state_hash),
    CHECK (expires_at > created_at)
);

CREATE INDEX oidc_login_transactions_expires_at_idx ON oidc_login_transactions (expires_at);

-- ---------- rate limits ----------

CREATE TABLE auth_rate_limits (
    bucket        TEXT NOT NULL CHECK (bucket ~ '^[a-z0-9_.-]+$' AND length(bucket) <= 100),
    key_hash      BYTEA NOT NULL CHECK (octet_length(key_hash) = 32),
    window_start  TIMESTAMPTZ NOT NULL,
    hits          INTEGER NOT NULL DEFAULT 0 CHECK (hits >= 0),
    PRIMARY KEY (bucket, key_hash, window_start)
);

CREATE INDEX auth_rate_limits_window_start_idx ON auth_rate_limits (window_start);

-- ---------- audit log ----------

CREATE TABLE audit_log (
    id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    occurred_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    actor_user_id  BIGINT REFERENCES users(id) ON DELETE SET NULL,
    action         TEXT NOT NULL CHECK (action ~ '^[a-z_]+(\.[a-z_]+)+$' AND length(action) <= 100),
    target_type    TEXT CHECK (target_type IS NULL OR target_type ~ '^[a-z_]+$'),
    target_id      TEXT CHECK (target_id IS NULL OR length(target_id) <= 100),
    details        JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object')
);

CREATE INDEX audit_log_occurred_at_idx ON audit_log (occurred_at DESC, id DESC);
CREATE INDEX audit_log_actor_idx ON audit_log (actor_user_id, occurred_at DESC);

-- Entries are append-only. Deletion stays possible for the retention period
-- that pre-launch requirement P-2 will define. Setting actor_user_id to NULL
-- when a user row is removed (ON DELETE SET NULL) is the only allowed update.
CREATE FUNCTION audit_log_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.actor_user_id IS NULL AND OLD.actor_user_id IS NOT NULL
       AND (NEW.id, NEW.occurred_at, NEW.action, NEW.target_type, NEW.target_id, NEW.details)
           IS NOT DISTINCT FROM
           (OLD.id, OLD.occurred_at, OLD.action, OLD.target_type, OLD.target_id, OLD.details) THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'audit_log entries cannot be changed' USING ERRCODE = 'check_violation';
END $$;

CREATE TRIGGER audit_log_append_only
    BEFORE UPDATE ON audit_log
    FOR EACH ROW EXECUTE FUNCTION audit_log_append_only();

-- ---------- the last active admin ----------

-- Serialised with a transaction-level advisory lock, so two concurrent changes
-- cannot each remove "the other" last admin.
CREATE FUNCTION users_keep_one_active_admin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.role = 'admin' AND OLD.status = 'active'
       AND (TG_OP = 'DELETE' OR NEW.role <> 'admin' OR NEW.status <> 'active') THEN
        PERFORM pg_advisory_xact_lock(hashtextextended('users.last_active_admin', 0));
        IF NOT EXISTS (
            SELECT 1 FROM users
            WHERE role = 'admin' AND status = 'active' AND id <> OLD.id
        ) THEN
            RAISE EXCEPTION 'the last active admin cannot be demoted, disabled or deleted'
                USING ERRCODE = 'check_violation', CONSTRAINT = 'users_last_active_admin';
        END IF;
    END IF;
    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER users_keep_one_active_admin
    BEFORE UPDATE OF role, status OR DELETE ON users
    FOR EACH ROW EXECUTE FUNCTION users_keep_one_active_admin();

-- ---------- publication status of works ----------

-- Adding a column with a constant default does not rewrite or touch any other
-- column: ids, titles, timestamps and IMSLP data stay exactly as they are.
ALTER TABLE works
    ADD COLUMN publication_status TEXT NOT NULL DEFAULT 'published'
        CHECK (publication_status IN ('published', 'pending', 'hidden'));

CREATE INDEX works_unpublished_idx ON works (publication_status) WHERE publication_status <> 'published';
