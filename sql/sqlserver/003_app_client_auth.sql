-- trout 003_app_client_auth (SQL Server)
--
-- What each deployment of the scaffolded app has observed about its users'
-- tokens, so /trout:status can say whether the privileged role claim is actually
-- arriving. A plugin cannot assign the Entra app role, so without this a
-- misconfiguration surfaces the first time somebody tries to approve, not at
-- install.
--
--   role_claim_type     the claim the app checks for the approver role (roles)
--   approver_role       the value it looks for (Trout.Approver)
--   allowlist_count     how many identifiers the config allowlist holds; the
--                       fallback when the role claim is absent
--   principal_seen_at   last time a signed-in person was resolved
--   role_claim_seen_at  last time that person's token carried role_claim_type at all
--   approver_seen_at    last time it carried approver_role itself
--
-- Written by the app (client_kind = 'app') only. Additive: six nullable columns.

IF COL_LENGTH('trout_app_clients', 'role_claim_type') IS NULL
    ALTER TABLE trout_app_clients ADD role_claim_type NVARCHAR(200) NULL;
GO

IF COL_LENGTH('trout_app_clients', 'approver_role') IS NULL
    ALTER TABLE trout_app_clients ADD approver_role NVARCHAR(100) NULL;
GO

IF COL_LENGTH('trout_app_clients', 'allowlist_count') IS NULL
    ALTER TABLE trout_app_clients ADD allowlist_count INT NULL;
GO

IF COL_LENGTH('trout_app_clients', 'principal_seen_at') IS NULL
    ALTER TABLE trout_app_clients ADD principal_seen_at DATETIME2(3) NULL;
GO

IF COL_LENGTH('trout_app_clients', 'role_claim_seen_at') IS NULL
    ALTER TABLE trout_app_clients ADD role_claim_seen_at DATETIME2(3) NULL;
GO

IF COL_LENGTH('trout_app_clients', 'approver_seen_at') IS NULL
    ALTER TABLE trout_app_clients ADD approver_seen_at DATETIME2(3) NULL;
GO
