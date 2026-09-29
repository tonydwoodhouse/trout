-- trout 003_app_client_auth (Postgres)
--
-- Same semantics as sql/sqlserver/003_app_client_auth.sql: what each deployment
-- of the scaffolded app has observed about its users' tokens, so /trout:status
-- can say whether the privileged role claim is arriving. Additive: six nullable
-- columns.

ALTER TABLE trout_app_clients ADD COLUMN IF NOT EXISTS role_claim_type VARCHAR(200) NULL;

ALTER TABLE trout_app_clients ADD COLUMN IF NOT EXISTS approver_role VARCHAR(100) NULL;

ALTER TABLE trout_app_clients ADD COLUMN IF NOT EXISTS allowlist_count INTEGER NULL;

ALTER TABLE trout_app_clients ADD COLUMN IF NOT EXISTS principal_seen_at TIMESTAMPTZ NULL;

ALTER TABLE trout_app_clients ADD COLUMN IF NOT EXISTS role_claim_seen_at TIMESTAMPTZ NULL;

ALTER TABLE trout_app_clients ADD COLUMN IF NOT EXISTS approver_seen_at TIMESTAMPTZ NULL;
