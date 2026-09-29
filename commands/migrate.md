---
description: Apply pending trout migrations to the shared database, under lock, after confirming which apps are affected.
argument-hint: "[--dry-run]"
allowed-tools: Bash
---

# /trout:migrate

The only thing that migrates the trout database. Never automatic: not on app
startup, not as a side effect of `/trout:init`.

## The admin connection string

Both runs below, the dry run included, connect with the **admin** connection
string (DDL rights), not the runtime one in the project's trout config. The command asks
for it only when it has a terminal, and your shell does not have one, so it must
arrive as `--admin-connection` or in `TROUT_ADMIN_CONNECTION`. Otherwise the run
stops with "there is no terminal to ask on". Ask the user to set
`TROUT_ADMIN_CONNECTION` in the environment. Never write the string into a file,
never echo it back, never put it in a commit.

## First, always, a dry run

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/trout.mjs" migrate --dry-run
```

It prints the current schema version, what is pending, and **every app in
`trout_apps`** — which is to say every app that will be affected. Show that list to
the user.

## Then apply

The command refuses to run until the affected apps are named back to it:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/trout.mjs" migrate --confirm-apps "slug-a,slug-b"
```

Get that confirmation from the **user**, naming the apps. Do not fill in
`--confirm-apps` from the dry-run output on their behalf: the whole point of the
flag is that a human looked at the list.

The run takes `sp_getapplock` for its whole duration, so two migrations cannot
race. Each file applies inside a transaction and is recorded in `trout_meta` and
`trout_migrations` in that same transaction.

## What the runner will not do

- **Drop, rename or narrow anything.** A migration containing `DROP TABLE`,
  `DROP COLUMN`, `ALTER COLUMN`, `sp_rename`, `RENAME` or `TRUNCATE` is refused
  before it runs. A column drop breaks apps still running last quarter's scaffold.
- **Re-apply an edited file.** An applied migration is history; its checksum is
  recorded. If it has changed on disk the runner stops. Add a new numbered file.
- **Raise `min_client_version`.** That is a deliberate lever for the rare breaking
  change and is raised by hand, in SQL, never by a migration and never by the runner.

## Writing a new migration

Add `sql/sqlserver/00N_<name>.sql` **and** `sql/postgres/00N_<name>.sql` with the
same number and the same semantics. Postgres is not a target yet; it is kept in
step so the port is a port, and so nothing hard-codes T-SQL into the runner.
Additive only. In SQL Server, separate batches with `GO`.
