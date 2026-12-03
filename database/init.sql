-- Non-sensitive audit ledger schema.
-- Raw secrets, ciphertexts, IVs, and auth tags are strictly prohibited from disk storage.

CREATE TABLE IF NOT EXISTS audit_logs (
    id VARCHAR(32) PRIMARY KEY,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    ttl_seconds INTEGER NOT NULL CHECK (ttl_seconds > 0),
    burn_after_read BOOLEAN NOT NULL DEFAULT FALSE,
    status VARCHAR(16) NOT NULL CHECK (status IN ('ACTIVE', 'BURNED', 'EXPIRED')),
    handled_by_node VARCHAR(64) NOT NULL,
    burned_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_active_expiry ON audit_logs (status, expires_at)
    WHERE status = 'ACTIVE';