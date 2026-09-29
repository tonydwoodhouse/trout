---
description: Print, apply or check the database grants a trout login needs, including the one DELETE that lets attachments be removed.
argument-hint: "[--login name] [--kind app|agent] [--check | --apply]"
allowed-tools: Bash
---

# /trout:grants

The grants a trout login needs, generated from the tables the migrations actually
create rather than from a list kept by hand.

```bash
# read it first: prints the script, changes nothing
node "${CLAUDE_PLUGIN_ROOT}/scripts/trout.mjs" grants --login <login> --kind app

# ask the database what a connection can already do
node "${CLAUDE_PLUGIN_ROOT}/scripts/trout.mjs" grants --check --kind app --connection "<cs>"

# run it (needs the admin connection string, as /trout:migrate does)
node "${CLAUDE_PLUGIN_ROOT}/scripts/trout.mjs" grants --login <login> --kind app --apply
```

## The two kinds

- `--kind app` — the login the **scaffolded board inside the host web app** signs
  in as. `SELECT`, `INSERT`, `UPDATE` on `trout_` tables, `SELECT` only on
  `trout_meta` and `trout_migrations` (a migration writes those, and migrations do
  not run under this login), and `DELETE` on `trout_attachment_content` and nothing
  else.
- `--kind agent` — the login **this plugin and `trout-mcp`** use. The same, without
  the `DELETE`: the agent reads attachment metadata and never the bytes, so it never
  removes a file.

Neither gets DDL. Migrations run under a separate admin login that `/trout:migrate`
prompts for, uses once and never writes down.

## The DELETE, and why it is worth a command

Removing an attachment soft-deletes its metadata row, so the history still reads,
and **hard-deletes its bytes** — the one exception to trout never deleting
anything, because otherwise those bytes sit in every backup of a shared database
for ever.

Without that grant the board still runs, still takes uploads and still serves
downloads. Only removing a file is refused, with a notice saying a grant is missing
and a line in the app's log naming it. That is a failure nobody meets until weeks
after install, which is exactly why it is a command and a `--check` rather than a
sentence in the install notes.

## What it does not do

It never creates the server login: that needs a password, which is a decision and a
secret. The printed script carries the `CREATE LOGIN` line as a comment for whoever
holds those. `--apply` does create the *database user* for an existing login, which
needs neither.

`GRANT` is idempotent, so re-running after `/trout:migrate` adds a table is how a
login catches up.

## Checking

`--check` connects as the login being asked about, so it needs that login's own
connection string: the app's, not the agent's, when checking the app. With no
`--connection` it uses the one in the project's trout config, which is the agent's.
It exits 3 when something is missing, and names the command that fixes it.

`/trout:status` runs the same check on every status report, so a missing grant
surfaces at install rather than at the first removal.
