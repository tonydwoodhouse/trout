-- trout 002_soft_delete_joins (SQL Server)
--
-- The two join tables that carry agent-owned relationships get a deleted_at, so
-- removing a label from a task (or, later, unlinking two tasks) is an UPDATE.
-- The runtime login has no DELETE right and the schema never hard-deletes outside
-- trout_attachment_content, so without this a label once added could never come
-- off. Re-adding a removed label clears deleted_at on the same row, since the
-- primary key is the pair.
--
-- Additive: two new nullable columns, nothing else.

IF COL_LENGTH('trout_task_labels', 'deleted_at') IS NULL
    ALTER TABLE trout_task_labels ADD deleted_at DATETIME2(3) NULL;
GO

IF COL_LENGTH('trout_task_links', 'deleted_at') IS NULL
    ALTER TABLE trout_task_links ADD deleted_at DATETIME2(3) NULL;
GO
