-- trout 001_init (SQL Server)
--
-- The whole v1 schema. All timestamps are UTC. All keys are CHAR(12) base32 hash
-- IDs from a CSPRNG unless noted. app_id is carried on every table, including
-- comments and events, deliberately denormalised so cross-app reporting never
-- joins three tables to scope by system.
--
-- Deliberately absent:
--   * CHECK constraints on status/priority/environment. An older client meeting a
--     value it does not recognise must render the raw string, not throw, and a new
--     canonical value must not need a constraint drop (this directory is additive
--     only: never rename, never drop, never narrow).
--   * Cascades. Deletes are soft (deleted_at), with one exception documented on
--     trout_attachment_content.

-- ---------------------------------------------------------------- registry ----

IF OBJECT_ID('trout_apps', 'U') IS NULL
BEGIN
    CREATE TABLE trout_apps (
        app_id         CHAR(12)       NOT NULL CONSTRAINT PK_trout_apps PRIMARY KEY,
        slug           NVARCHAR(64)   NOT NULL,   -- human-chosen, committed to config
        name           NVARCHAR(200)  NOT NULL,
        plugin_version NVARCHAR(20)   NULL,       -- last version to run /trout:init
        created_at     DATETIME2(3)   NOT NULL,
        last_seen_at   DATETIME2(3)   NULL,
        CONSTRAINT UQ_trout_apps_slug UNIQUE (slug)
    );
END;
GO

-- One row per deployment of an app. Keyed by an explicit deployment_label from
-- config (production, staging, sam-laptop) because machine names and generated
-- ids churn, and staging must report its version independently of production.
IF OBJECT_ID('trout_app_clients', 'U') IS NULL
BEGIN
    CREATE TABLE trout_app_clients (
        client_id        CHAR(12)      NOT NULL CONSTRAINT PK_trout_app_clients PRIMARY KEY,
        app_id           CHAR(12)      NOT NULL,
        deployment_label NVARCHAR(64)  NOT NULL,
        plugin_version   NVARCHAR(20)  NULL,
        client_kind      VARCHAR(20)   NOT NULL CONSTRAINT DF_trout_app_clients_kind DEFAULT 'app',
        first_seen_at    DATETIME2(3)  NOT NULL,
        last_seen_at     DATETIME2(3)  NOT NULL,
        CONSTRAINT FK_trout_app_clients_app FOREIGN KEY (app_id) REFERENCES trout_apps (app_id),
        CONSTRAINT UQ_trout_app_clients UNIQUE (app_id, deployment_label, client_kind)
    );
END;
GO

IF OBJECT_ID('trout_boards', 'U') IS NULL
BEGIN
    CREATE TABLE trout_boards (
        board_id          CHAR(12)       NOT NULL CONSTRAINT PK_trout_boards PRIMARY KEY,
        app_id            CHAR(12)       NOT NULL,
        slug              NVARCHAR(64)   NOT NULL,
        name              NVARCHAR(200)  NOT NULL,
        key_prefix        NVARCHAR(16)   NOT NULL,   -- ACME in ACME-142
        next_key_seq      INT            NOT NULL,   -- minted under UPDLOCK
        visibility_policy NVARCHAR(100)  NULL,       -- app-side policy name, NULL = the board policy
        sort_order        FLOAT          NOT NULL CONSTRAINT DF_trout_boards_sort DEFAULT 1000,
        created_at        DATETIME2(3)   NOT NULL,
        updated_at        DATETIME2(3)   NOT NULL,
        deleted_at        DATETIME2(3)   NULL,
        CONSTRAINT FK_trout_boards_app FOREIGN KEY (app_id) REFERENCES trout_apps (app_id)
    );
END;
GO

-- One row per person per auth scheme. Upserted on (app_id, auth_scheme,
-- external_id) with the display name snapshotted, so a rename does not fork the
-- row and reporting can reconcile one person across apps.
IF OBJECT_ID('trout_principals', 'U') IS NULL
BEGIN
    CREATE TABLE trout_principals (
        principal_id  CHAR(12)       NOT NULL CONSTRAINT PK_trout_principals PRIMARY KEY,
        app_id        CHAR(12)       NOT NULL,
        auth_scheme   VARCHAR(32)    NOT NULL,   -- entra, legacy, ...
        external_id   NVARCHAR(200)  NOT NULL,   -- oid for entra
        display_name  NVARCHAR(200)  NOT NULL,
        email         NVARCHAR(320)  NULL,
        created_at    DATETIME2(3)   NOT NULL,
        updated_at    DATETIME2(3)   NOT NULL,
        last_seen_at  DATETIME2(3)   NULL,
        CONSTRAINT FK_trout_principals_app FOREIGN KEY (app_id) REFERENCES trout_apps (app_id)
    );
END;
GO

-- ------------------------------------------------------------------- work ----

IF OBJECT_ID('trout_tasks', 'U') IS NULL
BEGIN
    CREATE TABLE trout_tasks (
        task_id       CHAR(12)       NOT NULL CONSTRAINT PK_trout_tasks PRIMARY KEY,
        app_id        CHAR(12)       NOT NULL,
        board_id      CHAR(12)       NOT NULL,
        task_key      NVARCHAR(32)   NOT NULL,   -- ACME-142, unique per board, mandatory in commits
        title         NVARCHAR(400)  NOT NULL,
        description   NVARCHAR(MAX)  NULL,
        status        VARCHAR(20)    NOT NULL,   -- backlog|needs_triage|todo|in_progress|blocked|in_review|done|cancelled
        priority      VARCHAR(10)    NOT NULL,   -- none|low|medium|high|urgent
        assignee_id   CHAR(12)       NULL,
        reporter_id   CHAR(12)       NULL,
        parent_id     CHAR(12)       NULL,       -- epics, unused in v1
        due_at        DATETIME2(3)   NULL,
        started_at    DATETIME2(3)   NULL,
        completed_at  DATETIME2(3)   NULL,
        sort_order    FLOAT          NOT NULL,   -- float so a reorder is one update, not a renumber
        custom_fields NVARCHAR(MAX)  NULL,       -- JSON; the agent writes it only when asked
        created_at    DATETIME2(3)   NOT NULL,
        updated_at    DATETIME2(3)   NOT NULL,
        deleted_at    DATETIME2(3)   NULL,
        CONSTRAINT FK_trout_tasks_app      FOREIGN KEY (app_id)      REFERENCES trout_apps (app_id),
        CONSTRAINT FK_trout_tasks_board    FOREIGN KEY (board_id)    REFERENCES trout_boards (board_id),
        CONSTRAINT FK_trout_tasks_assignee FOREIGN KEY (assignee_id) REFERENCES trout_principals (principal_id),
        CONSTRAINT FK_trout_tasks_reporter FOREIGN KEY (reporter_id) REFERENCES trout_principals (principal_id),
        CONSTRAINT FK_trout_tasks_parent   FOREIGN KEY (parent_id)   REFERENCES trout_tasks (task_id)
    );
END;
GO

IF OBJECT_ID('trout_comments', 'U') IS NULL
BEGIN
    CREATE TABLE trout_comments (
        comment_id          CHAR(12)       NOT NULL CONSTRAINT PK_trout_comments PRIMARY KEY,
        app_id              CHAR(12)       NOT NULL,
        task_id             CHAR(12)       NOT NULL,
        author_principal_id CHAR(12)       NULL,       -- NULL when actor_type = 'agent'
        actor_type          VARCHAR(10)    NOT NULL,   -- human|agent
        body                NVARCHAR(MAX)  NOT NULL,
        parent_comment_id   CHAR(12)       NULL,
        created_at          DATETIME2(3)   NOT NULL,
        updated_at          DATETIME2(3)   NOT NULL,
        deleted_at          DATETIME2(3)   NULL,
        CONSTRAINT FK_trout_comments_app    FOREIGN KEY (app_id)              REFERENCES trout_apps (app_id),
        CONSTRAINT FK_trout_comments_task   FOREIGN KEY (task_id)             REFERENCES trout_tasks (task_id),
        CONSTRAINT FK_trout_comments_author FOREIGN KEY (author_principal_id) REFERENCES trout_principals (principal_id),
        CONSTRAINT FK_trout_comments_parent FOREIGN KEY (parent_comment_id)   REFERENCES trout_comments (comment_id)
    );
END;
GO

IF OBJECT_ID('trout_labels', 'U') IS NULL
BEGIN
    CREATE TABLE trout_labels (
        label_id   CHAR(12)       NOT NULL CONSTRAINT PK_trout_labels PRIMARY KEY,
        app_id     CHAR(12)       NOT NULL,
        board_id   CHAR(12)       NOT NULL,
        name       NVARCHAR(100)  NOT NULL,
        colour     NVARCHAR(20)   NULL,
        created_at DATETIME2(3)   NOT NULL,
        deleted_at DATETIME2(3)   NULL,
        CONSTRAINT FK_trout_labels_app   FOREIGN KEY (app_id)   REFERENCES trout_apps (app_id),
        CONSTRAINT FK_trout_labels_board FOREIGN KEY (board_id) REFERENCES trout_boards (board_id)
    );
END;
GO

IF OBJECT_ID('trout_task_labels', 'U') IS NULL
BEGIN
    CREATE TABLE trout_task_labels (
        task_id    CHAR(12)     NOT NULL,
        label_id   CHAR(12)     NOT NULL,
        app_id     CHAR(12)     NOT NULL,
        created_at DATETIME2(3) NOT NULL,
        CONSTRAINT PK_trout_task_labels PRIMARY KEY (task_id, label_id),
        CONSTRAINT FK_trout_task_labels_task  FOREIGN KEY (task_id)  REFERENCES trout_tasks (task_id),
        CONSTRAINT FK_trout_task_labels_label FOREIGN KEY (label_id) REFERENCES trout_labels (label_id),
        CONSTRAINT FK_trout_task_labels_app   FOREIGN KEY (app_id)   REFERENCES trout_apps (app_id)
    );
END;
GO

IF OBJECT_ID('trout_task_links', 'U') IS NULL
BEGIN
    CREATE TABLE trout_task_links (
        task_id         CHAR(12)     NOT NULL,
        related_task_id CHAR(12)     NOT NULL,
        link_type       VARCHAR(20)  NOT NULL,   -- blocks|relates_to|duplicates
        app_id          CHAR(12)     NOT NULL,
        created_at      DATETIME2(3) NOT NULL,
        CONSTRAINT PK_trout_task_links PRIMARY KEY (task_id, related_task_id, link_type),
        CONSTRAINT FK_trout_task_links_task    FOREIGN KEY (task_id)         REFERENCES trout_tasks (task_id),
        CONSTRAINT FK_trout_task_links_related FOREIGN KEY (related_task_id) REFERENCES trout_tasks (task_id),
        CONSTRAINT FK_trout_task_links_app     FOREIGN KEY (app_id)          REFERENCES trout_apps (app_id)
    );
END;
GO

-- Append-only. Every write to trout_tasks writes a row here in the same
-- transaction; this log is also how the agent sees what humans did while it was
-- away, so it reads as a two-party conversation.
IF OBJECT_ID('trout_task_events', 'U') IS NULL
BEGIN
    CREATE TABLE trout_task_events (
        event_id           CHAR(12)       NOT NULL CONSTRAINT PK_trout_task_events PRIMARY KEY,
        app_id             CHAR(12)       NOT NULL,
        task_id            CHAR(12)       NOT NULL,
        actor_principal_id CHAR(12)       NULL,       -- NULL when actor_type = 'agent'
        actor_type         VARCHAR(10)    NOT NULL,   -- human|agent|system
        field              NVARCHAR(64)   NOT NULL,   -- status, priority, created, comment, ...
        old_value          NVARCHAR(MAX)  NULL,
        new_value          NVARCHAR(MAX)  NULL,
        occurred_at        DATETIME2(3)   NOT NULL,
        CONSTRAINT FK_trout_task_events_app   FOREIGN KEY (app_id)             REFERENCES trout_apps (app_id),
        CONSTRAINT FK_trout_task_events_task  FOREIGN KEY (task_id)            REFERENCES trout_tasks (task_id),
        CONSTRAINT FK_trout_task_events_actor FOREIGN KEY (actor_principal_id) REFERENCES trout_principals (principal_id)
    );
END;
GO

-- --------------------------------------------------------------- releases ----
-- A release is a batch of tasks, not a task. A task's deployment state is derived
-- from the furthest environment any release containing it has reached, never
-- stored, so the badge on a card cannot drift. Environment lives here and nowhere
-- else: not on the app, not on the task.

IF OBJECT_ID('trout_releases', 'U') IS NULL
BEGIN
    CREATE TABLE trout_releases (
        release_id CHAR(12)       NOT NULL CONSTRAINT PK_trout_releases PRIMARY KEY,
        app_id     CHAR(12)       NOT NULL,
        label      NVARCHAR(100)  NOT NULL,   -- 2026.9.3
        notes      NVARCHAR(MAX)  NULL,
        created_by CHAR(12)       NULL,
        created_at DATETIME2(3)   NOT NULL,
        deleted_at DATETIME2(3)   NULL,
        CONSTRAINT FK_trout_releases_app     FOREIGN KEY (app_id)     REFERENCES trout_apps (app_id),
        CONSTRAINT FK_trout_releases_creator FOREIGN KEY (created_by) REFERENCES trout_principals (principal_id)
    );
END;
GO

IF OBJECT_ID('trout_release_tasks', 'U') IS NULL
BEGIN
    CREATE TABLE trout_release_tasks (
        release_id CHAR(12)     NOT NULL,
        task_id    CHAR(12)     NOT NULL,
        app_id     CHAR(12)     NOT NULL,
        created_at DATETIME2(3) NOT NULL,
        CONSTRAINT PK_trout_release_tasks PRIMARY KEY (release_id, task_id),
        CONSTRAINT FK_trout_release_tasks_release FOREIGN KEY (release_id) REFERENCES trout_releases (release_id),
        CONSTRAINT FK_trout_release_tasks_task    FOREIGN KEY (task_id)    REFERENCES trout_tasks (task_id),
        CONSTRAINT FK_trout_release_tasks_app     FOREIGN KEY (app_id)     REFERENCES trout_apps (app_id)
    );
END;
GO

IF OBJECT_ID('trout_release_environments', 'U') IS NULL
BEGIN
    CREATE TABLE trout_release_environments (
        release_id  CHAR(12)     NOT NULL,
        app_id      CHAR(12)     NOT NULL,
        environment VARCHAR(32)  NOT NULL,   -- staging|production|...
        status      VARCHAR(20)  NOT NULL,   -- pending|deploying|deployed|failed|rolled_back
        pipeline_rank INT        NOT NULL CONSTRAINT DF_trout_release_env_rank DEFAULT 0,  -- how far along the pipeline; the badge takes the max
        deployed_at DATETIME2(3) NULL,
        updated_at  DATETIME2(3) NOT NULL,
        CONSTRAINT PK_trout_release_environments PRIMARY KEY (release_id, environment),
        CONSTRAINT FK_trout_release_env_release FOREIGN KEY (release_id) REFERENCES trout_releases (release_id),
        CONSTRAINT FK_trout_release_env_app     FOREIGN KEY (app_id)     REFERENCES trout_apps (app_id)
    );
END;
GO

-- ------------------------------------------------------------ attachments ----

IF OBJECT_ID('trout_attachments', 'U') IS NULL
BEGIN
    CREATE TABLE trout_attachments (
        attachment_id CHAR(12)       NOT NULL CONSTRAINT PK_trout_attachments PRIMARY KEY,
        app_id        CHAR(12)       NOT NULL,
        task_id       CHAR(12)       NOT NULL,
        filename      NVARCHAR(255)  NOT NULL,
        content_type  NVARCHAR(127)  NOT NULL,   -- declared, allowlisted, not trusted
        size_bytes    BIGINT         NOT NULL,
        storage_kind  VARCHAR(16)    NOT NULL,   -- db today; blob later is a data migration, not a schema change
        uploaded_by   CHAR(12)       NULL,
        uploaded_at   DATETIME2(3)   NOT NULL,
        deleted_at    DATETIME2(3)   NULL,
        CONSTRAINT FK_trout_attachments_app      FOREIGN KEY (app_id)      REFERENCES trout_apps (app_id),
        CONSTRAINT FK_trout_attachments_task     FOREIGN KEY (task_id)     REFERENCES trout_tasks (task_id),
        CONSTRAINT FK_trout_attachments_uploader FOREIGN KEY (uploaded_by) REFERENCES trout_principals (principal_id)
    );
END;
GO

-- Bytes and nothing else, so listing a task's attachments never drags megabytes
-- through the query. Deleting an attachment soft-deletes the metadata row and
-- HARD-deletes the row here: the one exception to never deleting, because these
-- bytes otherwise sit in every full backup of the shared database forever.
IF OBJECT_ID('trout_attachment_content', 'U') IS NULL
BEGIN
    CREATE TABLE trout_attachment_content (
        attachment_id CHAR(12)        NOT NULL CONSTRAINT PK_trout_attachment_content PRIMARY KEY,
        content       VARBINARY(MAX)  NOT NULL,
        CONSTRAINT FK_trout_attachment_content FOREIGN KEY (attachment_id) REFERENCES trout_attachments (attachment_id)
    );
END;
GO

-- ---------------------------------------------------------------- indexes ----

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_trout_tasks_board_status' AND object_id = OBJECT_ID('trout_tasks'))
    CREATE INDEX IX_trout_tasks_board_status ON trout_tasks (app_id, board_id, status) INCLUDE (sort_order);
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UQ_trout_tasks_key' AND object_id = OBJECT_ID('trout_tasks'))
    CREATE UNIQUE INDEX UQ_trout_tasks_key ON trout_tasks (app_id, board_id, task_key);
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_trout_tasks_updated' AND object_id = OBJECT_ID('trout_tasks'))
    CREATE INDEX IX_trout_tasks_updated ON trout_tasks (app_id, updated_at);
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_trout_comments_task' AND object_id = OBJECT_ID('trout_comments'))
    CREATE INDEX IX_trout_comments_task ON trout_comments (app_id, task_id, created_at);
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_trout_task_events_task' AND object_id = OBJECT_ID('trout_task_events'))
    CREATE INDEX IX_trout_task_events_task ON trout_task_events (app_id, task_id, occurred_at);
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_trout_task_events_feed' AND object_id = OBJECT_ID('trout_task_events'))
    CREATE INDEX IX_trout_task_events_feed ON trout_task_events (app_id, occurred_at);
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UQ_trout_principals_external' AND object_id = OBJECT_ID('trout_principals'))
    CREATE UNIQUE INDEX UQ_trout_principals_external ON trout_principals (app_id, auth_scheme, external_id);
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UQ_trout_boards_slug' AND object_id = OBJECT_ID('trout_boards'))
    CREATE UNIQUE INDEX UQ_trout_boards_slug ON trout_boards (app_id, slug);
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UQ_trout_labels_name' AND object_id = OBJECT_ID('trout_labels'))
    CREATE UNIQUE INDEX UQ_trout_labels_name ON trout_labels (app_id, board_id, name);
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_trout_release_tasks_task' AND object_id = OBJECT_ID('trout_release_tasks'))
    CREATE INDEX IX_trout_release_tasks_task ON trout_release_tasks (app_id, task_id);
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_trout_attachments_task' AND object_id = OBJECT_ID('trout_attachments'))
    CREATE INDEX IX_trout_attachments_task ON trout_attachments (app_id, task_id);
GO
