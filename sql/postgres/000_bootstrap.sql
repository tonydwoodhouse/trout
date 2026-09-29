-- trout 000_bootstrap (Postgres)
-- Same numbering and same semantics as sql/sqlserver/000_bootstrap.sql.

CREATE TABLE IF NOT EXISTS trout_meta (
    singleton          CHAR(1)      NOT NULL PRIMARY KEY,
    schema_version     INTEGER      NOT NULL,
    min_client_version VARCHAR(20)  NOT NULL,
    applied_at         TIMESTAMPTZ  NOT NULL,
    CONSTRAINT ck_trout_meta_singleton CHECK (singleton = 'X')
);

CREATE TABLE IF NOT EXISTS trout_migrations (
    version    INTEGER      NOT NULL PRIMARY KEY,
    filename   VARCHAR(200) NOT NULL,
    checksum   CHAR(64)     NOT NULL,
    applied_at TIMESTAMPTZ  NOT NULL,
    applied_by VARCHAR(200) NULL
);
