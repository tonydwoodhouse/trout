-- trout 002_soft_delete_joins (Postgres)
--
-- Same semantics as sql/sqlserver/002_soft_delete_joins.sql: removing a label
-- from a task is an UPDATE of deleted_at, because the runtime login has no DELETE
-- right. Additive: two new nullable columns, nothing else.

ALTER TABLE trout_task_labels ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ NULL;

ALTER TABLE trout_task_links ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ NULL;
