-- trout 000_bootstrap (SQL Server)
-- Schema-state tables only. Applied by the migration runner before any numbered
-- migration, and safe to re-run. Everything else lives in numbered files.
-- Additive only: never rename, drop or narrow a column in this directory.

IF OBJECT_ID('trout_meta', 'U') IS NULL
BEGIN
    CREATE TABLE trout_meta (
        singleton          CHAR(1)        NOT NULL CONSTRAINT PK_trout_meta PRIMARY KEY,
        schema_version     INT            NOT NULL,
        min_client_version NVARCHAR(20)   NOT NULL,
        applied_at         DATETIME2(3)   NOT NULL,
        CONSTRAINT CK_trout_meta_singleton CHECK (singleton = 'X')
    );
END;
GO

IF OBJECT_ID('trout_migrations', 'U') IS NULL
BEGIN
    CREATE TABLE trout_migrations (
        version     INT            NOT NULL CONSTRAINT PK_trout_migrations PRIMARY KEY,
        filename    NVARCHAR(200)  NOT NULL,
        checksum    CHAR(64)       NOT NULL,
        applied_at  DATETIME2(3)   NOT NULL,
        applied_by  NVARCHAR(200)  NULL
    );
END;
GO
