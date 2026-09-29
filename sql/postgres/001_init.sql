-- trout 001_init (Postgres)
--
-- A port of sql/sqlserver/001_init.sql: same numbering, same table and column
-- names, same semantics. Unused in v1 and kept in step deliberately, so that
-- T-SQL cannot quietly leak into the migration runner.
--
-- Type mapping against the SQL Server file:
--   NVARCHAR(n) -> VARCHAR(n)      NVARCHAR(MAX) -> TEXT
--   DATETIME2(3) -> TIMESTAMPTZ    FLOAT -> DOUBLE PRECISION
--   VARBINARY(MAX) -> BYTEA        JSON held in NVARCHAR(MAX) -> JSONB
--   BIGINT -> BIGINT               CHAR(12) -> CHAR(12)
-- The same deliberate absences apply: no CHECK constraints on status, priority
-- or environment, and no cascades.

-- ---------------------------------------------------------------- registry ----

CREATE TABLE IF NOT EXISTS trout_apps (
    app_id         CHAR(12)     NOT NULL PRIMARY KEY,
    slug           VARCHAR(64)  NOT NULL UNIQUE,
    name           VARCHAR(200) NOT NULL,
    plugin_version VARCHAR(20)  NULL,
    created_at     TIMESTAMPTZ  NOT NULL,
    last_seen_at   TIMESTAMPTZ  NULL
);

CREATE TABLE IF NOT EXISTS trout_app_clients (
    client_id        CHAR(12)    NOT NULL PRIMARY KEY,
    app_id           CHAR(12)    NOT NULL REFERENCES trout_apps (app_id),
    deployment_label VARCHAR(64) NOT NULL,
    plugin_version   VARCHAR(20) NULL,
    client_kind      VARCHAR(20) NOT NULL DEFAULT 'app',
    first_seen_at    TIMESTAMPTZ NOT NULL,
    last_seen_at     TIMESTAMPTZ NOT NULL,
    CONSTRAINT uq_trout_app_clients UNIQUE (app_id, deployment_label, client_kind)
);

CREATE TABLE IF NOT EXISTS trout_boards (
    board_id          CHAR(12)         NOT NULL PRIMARY KEY,
    app_id            CHAR(12)         NOT NULL REFERENCES trout_apps (app_id),
    slug              VARCHAR(64)      NOT NULL,
    name              VARCHAR(200)     NOT NULL,
    key_prefix        VARCHAR(16)      NOT NULL,
    next_key_seq      INTEGER          NOT NULL,
    visibility_policy VARCHAR(100)     NULL,
    sort_order        DOUBLE PRECISION NOT NULL DEFAULT 1000,
    created_at        TIMESTAMPTZ      NOT NULL,
    updated_at        TIMESTAMPTZ      NOT NULL,
    deleted_at        TIMESTAMPTZ      NULL
);

CREATE TABLE IF NOT EXISTS trout_principals (
    principal_id CHAR(12)     NOT NULL PRIMARY KEY,
    app_id       CHAR(12)     NOT NULL REFERENCES trout_apps (app_id),
    auth_scheme  VARCHAR(32)  NOT NULL,
    external_id  VARCHAR(200) NOT NULL,
    display_name VARCHAR(200) NOT NULL,
    email        VARCHAR(320) NULL,
    created_at   TIMESTAMPTZ  NOT NULL,
    updated_at   TIMESTAMPTZ  NOT NULL,
    last_seen_at TIMESTAMPTZ  NULL
);

-- ------------------------------------------------------------------- work ----

CREATE TABLE IF NOT EXISTS trout_tasks (
    task_id       CHAR(12)         NOT NULL PRIMARY KEY,
    app_id        CHAR(12)         NOT NULL REFERENCES trout_apps (app_id),
    board_id      CHAR(12)         NOT NULL REFERENCES trout_boards (board_id),
    task_key      VARCHAR(32)      NOT NULL,
    title         VARCHAR(400)     NOT NULL,
    description   TEXT             NULL,
    status        VARCHAR(20)      NOT NULL,
    priority      VARCHAR(10)      NOT NULL,
    assignee_id   CHAR(12)         NULL REFERENCES trout_principals (principal_id),
    reporter_id   CHAR(12)         NULL REFERENCES trout_principals (principal_id),
    parent_id     CHAR(12)         NULL REFERENCES trout_tasks (task_id),
    due_at        TIMESTAMPTZ      NULL,
    started_at    TIMESTAMPTZ      NULL,
    completed_at  TIMESTAMPTZ      NULL,
    sort_order    DOUBLE PRECISION NOT NULL,
    custom_fields JSONB            NULL,
    created_at    TIMESTAMPTZ      NOT NULL,
    updated_at    TIMESTAMPTZ      NOT NULL,
    deleted_at    TIMESTAMPTZ      NULL
);

CREATE TABLE IF NOT EXISTS trout_comments (
    comment_id          CHAR(12)    NOT NULL PRIMARY KEY,
    app_id              CHAR(12)    NOT NULL REFERENCES trout_apps (app_id),
    task_id             CHAR(12)    NOT NULL REFERENCES trout_tasks (task_id),
    author_principal_id CHAR(12)    NULL REFERENCES trout_principals (principal_id),
    actor_type          VARCHAR(10) NOT NULL,
    body                TEXT        NOT NULL,
    parent_comment_id   CHAR(12)    NULL REFERENCES trout_comments (comment_id),
    created_at          TIMESTAMPTZ NOT NULL,
    updated_at          TIMESTAMPTZ NOT NULL,
    deleted_at          TIMESTAMPTZ NULL
);

CREATE TABLE IF NOT EXISTS trout_labels (
    label_id   CHAR(12)     NOT NULL PRIMARY KEY,
    app_id     CHAR(12)     NOT NULL REFERENCES trout_apps (app_id),
    board_id   CHAR(12)     NOT NULL REFERENCES trout_boards (board_id),
    name       VARCHAR(100) NOT NULL,
    colour     VARCHAR(20)  NULL,
    created_at TIMESTAMPTZ  NOT NULL,
    deleted_at TIMESTAMPTZ  NULL
);

CREATE TABLE IF NOT EXISTS trout_task_labels (
    task_id    CHAR(12)    NOT NULL REFERENCES trout_tasks (task_id),
    label_id   CHAR(12)    NOT NULL REFERENCES trout_labels (label_id),
    app_id     CHAR(12)    NOT NULL REFERENCES trout_apps (app_id),
    created_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (task_id, label_id)
);

CREATE TABLE IF NOT EXISTS trout_task_links (
    task_id         CHAR(12)    NOT NULL REFERENCES trout_tasks (task_id),
    related_task_id CHAR(12)    NOT NULL REFERENCES trout_tasks (task_id),
    link_type       VARCHAR(20) NOT NULL,
    app_id          CHAR(12)    NOT NULL REFERENCES trout_apps (app_id),
    created_at      TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (task_id, related_task_id, link_type)
);

CREATE TABLE IF NOT EXISTS trout_task_events (
    event_id           CHAR(12)    NOT NULL PRIMARY KEY,
    app_id             CHAR(12)    NOT NULL REFERENCES trout_apps (app_id),
    task_id            CHAR(12)    NOT NULL REFERENCES trout_tasks (task_id),
    actor_principal_id CHAR(12)    NULL REFERENCES trout_principals (principal_id),
    actor_type         VARCHAR(10) NOT NULL,
    field              VARCHAR(64) NOT NULL,
    old_value          TEXT        NULL,
    new_value          TEXT        NULL,
    occurred_at        TIMESTAMPTZ NOT NULL
);

-- --------------------------------------------------------------- releases ----

CREATE TABLE IF NOT EXISTS trout_releases (
    release_id CHAR(12)     NOT NULL PRIMARY KEY,
    app_id     CHAR(12)     NOT NULL REFERENCES trout_apps (app_id),
    label      VARCHAR(100) NOT NULL,
    notes      TEXT         NULL,
    created_by CHAR(12)     NULL REFERENCES trout_principals (principal_id),
    created_at TIMESTAMPTZ  NOT NULL,
    deleted_at TIMESTAMPTZ  NULL
);

CREATE TABLE IF NOT EXISTS trout_release_tasks (
    release_id CHAR(12)    NOT NULL REFERENCES trout_releases (release_id),
    task_id    CHAR(12)    NOT NULL REFERENCES trout_tasks (task_id),
    app_id     CHAR(12)    NOT NULL REFERENCES trout_apps (app_id),
    created_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (release_id, task_id)
);

CREATE TABLE IF NOT EXISTS trout_release_environments (
    release_id    CHAR(12)    NOT NULL REFERENCES trout_releases (release_id),
    app_id        CHAR(12)    NOT NULL REFERENCES trout_apps (app_id),
    environment   VARCHAR(32) NOT NULL,
    status        VARCHAR(20) NOT NULL,
    pipeline_rank INTEGER     NOT NULL DEFAULT 0,
    deployed_at   TIMESTAMPTZ NULL,
    updated_at    TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (release_id, environment)
);

-- ------------------------------------------------------------ attachments ----

CREATE TABLE IF NOT EXISTS trout_attachments (
    attachment_id CHAR(12)     NOT NULL PRIMARY KEY,
    app_id        CHAR(12)     NOT NULL REFERENCES trout_apps (app_id),
    task_id       CHAR(12)     NOT NULL REFERENCES trout_tasks (task_id),
    filename      VARCHAR(255) NOT NULL,
    content_type  VARCHAR(127) NOT NULL,
    size_bytes    BIGINT       NOT NULL,
    storage_kind  VARCHAR(16)  NOT NULL,
    uploaded_by   CHAR(12)     NULL REFERENCES trout_principals (principal_id),
    uploaded_at   TIMESTAMPTZ  NOT NULL,
    deleted_at    TIMESTAMPTZ  NULL
);

CREATE TABLE IF NOT EXISTS trout_attachment_content (
    attachment_id CHAR(12) NOT NULL PRIMARY KEY REFERENCES trout_attachments (attachment_id),
    content       BYTEA    NOT NULL
);

-- ---------------------------------------------------------------- indexes ----

CREATE INDEX        IF NOT EXISTS ix_trout_tasks_board_status  ON trout_tasks (app_id, board_id, status) INCLUDE (sort_order);
CREATE UNIQUE INDEX IF NOT EXISTS uq_trout_tasks_key           ON trout_tasks (app_id, board_id, task_key);
CREATE INDEX        IF NOT EXISTS ix_trout_tasks_updated       ON trout_tasks (app_id, updated_at);
CREATE INDEX        IF NOT EXISTS ix_trout_comments_task       ON trout_comments (app_id, task_id, created_at);
CREATE INDEX        IF NOT EXISTS ix_trout_task_events_task    ON trout_task_events (app_id, task_id, occurred_at);
CREATE INDEX        IF NOT EXISTS ix_trout_task_events_feed    ON trout_task_events (app_id, occurred_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_trout_principals_external ON trout_principals (app_id, auth_scheme, external_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_trout_boards_slug         ON trout_boards (app_id, slug);
CREATE UNIQUE INDEX IF NOT EXISTS uq_trout_labels_name         ON trout_labels (app_id, board_id, name);
CREATE INDEX        IF NOT EXISTS ix_trout_release_tasks_task  ON trout_release_tasks (app_id, task_id);
CREATE INDEX        IF NOT EXISTS ix_trout_attachments_task    ON trout_attachments (app_id, task_id);
