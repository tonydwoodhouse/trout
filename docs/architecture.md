# Trout architecture

How Trout is put together: the two halves, the shared schema, how versions are kept compatible across a fleet of apps, and how the agent, the board, releases and attachments work. For the reasons behind individual choices, see [design notes](design-notes.md). For wiring Trout into an app, see [host integration](host-integration.md).

## What Trout is

Trout is a Claude plugin that drops an agent-maintained task board into an existing web app, storing tasks in a central database shared by every app that installs it. The name is short for Task Routing.

Two halves that must agree on one schema:

1. **Scaffolded runtime** — SQL migrations, an API surface and a board page generated into the host app. This is what users see, and it runs in production.
2. **Agent interface** — an MCP server run locally by Claude Code, pointed at the same database. This is how tasks actually get maintained.

The humans are a team and its stakeholders, already authenticated by the host app. They create tasks, comment, cancel, and perform three privileged actions (approve, request changes, reopen). Everything else — priority, assignee, labels, dates, all forward movement through the board — is agent-owned.

The central database is the whole point: every table carries `app_id`, so one store can report across every app that uses it.

## Architecture

```mermaid
flowchart LR
  CC[Claude Code] --> MCP[trout-mcp<br/>Node]
  MCP --> DB[(Central DB<br/>SQL Server)]
  APP[Host app<br/>ASP.NET] --> DB
  USER[Team] --> APP
```

The MCP server and the host app are independent clients of one database. Neither calls the other. The plugin's job is to keep both honest about the same schema.

### Dialect strategy

Migrations are numbered `.sql` files, one directory per dialect, same numbering and same semantics. No ORM, no generated DDL. Two dialects diverge on types and on locking, so keep the differences in the files rather than in the runner:

| Concern | SQL Server | Postgres |
| --- | --- | --- |
| Key type | `CHAR(12)` | `CHAR(12)` |
| Timestamps | `DATETIME2(3)` UTC | `TIMESTAMPTZ` |
| JSON column | `NVARCHAR(MAX)` | `JSONB` |
| Bytes | `VARBINARY(MAX)` | `BYTEA` |
| Migration lock | `sp_getapplock` | `pg_advisory_lock` |

SQL Server is the supported dialect. `sql/postgres/` is kept in step with `sql/sqlserver/`, so the second dialect is a port rather than a refactor, and so nothing hard-codes T-SQL into the runner.

Queries in both the MCP server and the scaffolded C# live in one place per stack, not scattered. In Node that's a thin repository module; in C# it's a repository class. Parameterised throughout, no string concatenation.

## Database schema

All tables prefixed `trout_`, even though the database is dedicated. All timestamps UTC. All keys `CHAR(12)` hash IDs except where noted. `app_id` appears on every table including comments and events — denormalised deliberately, so reporting never joins three tables to scope by system.

Keys are 12 characters of base32 drawn from a CSPRNG — random, never content-derived. Nothing requires the same task to hash alike in two stores, and 12 base32 characters make concurrent-write collisions negligible. The readable key is separate: `<key_prefix>-<n>`, e.g. `ACME-142`, minted from `trout_boards.next_key_seq` and unique per board. That key must appear in commit messages and PR titles — release linking matches on the literal string, so a commit without one is invisible to the agent at deploy time.

| Table | Purpose | Notable columns |
| --- | --- | --- |
| `trout_meta` | Single row, schema state | `schema_version`, `min_client_version`, `applied_at` |
| `trout_apps` | Registry of installed apps | `app_id`, `slug` (unique), `name`, `plugin_version`, `last_seen_at` |
| `trout_boards` | Boards within an app | `board_id`, `app_id`, `slug`, `name`, `key_prefix`, `next_key_seq`, `visibility_policy` |
| `trout_principals` | People, per auth scheme | `principal_id`, `app_id`, `auth_scheme`, `external_id`, `display_name`, `email` |
| `trout_tasks` | The work | see below |
| `trout_comments` | Threaded discussion | `comment_id`, `app_id`, `task_id`, `author_principal_id`, `actor_type`, `body`, `parent_comment_id` |
| `trout_labels` | Per-board label vocabulary | `label_id`, `app_id`, `board_id`, `name`, `colour` |
| `trout_task_labels` | Join | `task_id`, `label_id`, `app_id` |
| `trout_task_links` | Typed relationships | `task_id`, `related_task_id`, `link_type`, `app_id` |
| `trout_task_events` | Append-only audit log | `event_id`, `app_id`, `task_id`, `actor_principal_id`, `actor_type`, `field`, `old_value`, `new_value`, `occurred_at` |
| `trout_releases` | A shipped batch | `release_id`, `app_id`, `label`, `notes`, `created_by`, `created_at` |
| `trout_release_tasks` | Join | `release_id`, `task_id`, `app_id` |
| `trout_release_environments` | Per-environment progress | `release_id`, `app_id`, `environment`, `status`, `deployed_at` |
| `trout_attachments` | Metadata | `attachment_id`, `app_id`, `task_id`, `filename`, `content_type`, `size_bytes`, `storage_kind`, `uploaded_by`, `uploaded_at` |
| `trout_attachment_content` | Bytes only | `attachment_id`, `content` |
| trout\_app\_clients | Deployments of an app | client\_id, app\_id, deployment\_label, plugin\_version, last\_seen\_at |

### trout\_tasks

```sql
CREATE TABLE trout_tasks (
  task_id           CHAR(12)       NOT NULL PRIMARY KEY,
  app_id            CHAR(12)       NOT NULL,
  board_id          CHAR(12)       NOT NULL,
  task_key          NVARCHAR(32)   NOT NULL,   -- ACME-142, unique per board
  title             NVARCHAR(400)  NOT NULL,
  description       NVARCHAR(MAX)  NULL,
  status            VARCHAR(20)    NOT NULL,   -- canonical set below
  priority          VARCHAR(10)    NOT NULL,   -- none|low|medium|high|urgent
  assignee_id       CHAR(12)       NULL,
  reporter_id       CHAR(12)       NULL,
  parent_id         CHAR(12)       NULL,       -- reserved for epics
  due_at            DATETIME2(3)   NULL,
  started_at        DATETIME2(3)   NULL,
  completed_at      DATETIME2(3)   NULL,
  sort_order        FLOAT          NOT NULL,
  custom_fields     NVARCHAR(MAX)  NULL,       -- JSON, agent writes only on request
  created_at        DATETIME2(3)   NOT NULL,
  updated_at        DATETIME2(3)   NOT NULL,
  deleted_at        DATETIME2(3)   NULL
);
```

Canonical statuses, fixed: `backlog`, `needs_triage`, `todo`, `in_progress`, `blocked`, `in_review`, `done`, `cancelled`. Display labels and column order are app config, not data.

### Rules that apply everywhere

- Soft delete via `deleted_at`. Never `DELETE`, with one exception: hard-delete `trout_attachment_content` rows when an attachment is removed, so backups don't carry dead bytes forever.
- Unknown enum values must not throw. An older client seeing a status it doesn't recognise renders the raw string and leaves the row alone.
- `sort_order` as a float so reordering is one update, not a renumber.
- Every write to `trout_tasks` writes a matching `trout_task_events` row in the same transaction.

### Indexes

```
trout_tasks       (app_id, board_id, status) INCLUDE (sort_order)
trout_tasks       (app_id, board_id, task_key) UNIQUE
trout_tasks       (app_id, updated_at)
trout_comments    (app_id, task_id, created_at)
trout_task_events (app_id, task_id, occurred_at)
trout_task_events (app_id, occurred_at)
trout_principals  (app_id, auth_scheme, external_id) UNIQUE
trout_boards      (app_id, slug) UNIQUE
```

## Migrations and version skew

One database, many apps, each on whatever plugin version it last installed. The database is the authority.

`trout_meta` carries two numbers:

- `schema_version` — what's actually deployed
- `min_client_version` — the oldest plugin version still safe to read and write

On startup a client compares its own version to both:

```mermaid
flowchart TD
  A[Client starts] --> B{Below min_client_version?}
  B -->|Yes| C[Refuse writes<br/>tell human to upgrade]
  B -->|No| D{Below schema_version?}
  D -->|Yes| E[Warn, keep working]
  D -->|No| F[Normal operation]
```

That gives a deliberate lever for the rare breaking change without nagging about every additive one.

### Rules

1. **Additive only.** New nullable columns, new tables, new indexes. Never a rename, never a drop, never a type narrowing. A column drop breaks apps still running last quarter's scaffold.
2. **Never automatic.** Migrations run from `/trout:migrate` alone, never on app startup and never as a side effect of `/trout:init` finding an existing database. Otherwise any developer with DDL rights silently migrates the fleet.
3. **Locked.** Wrap the run in `sp_getapplock` so two inits can't race. Each migration file applies inside a transaction; record it in `trout_meta` in that same transaction.
4. **Confirmed.** Before running, list every app in `trout_apps` and require explicit confirmation naming them.
5. **Raise `min_client_version` by hand.** It is never bumped automatically by a migration.

### Init flow

```mermaid
flowchart TD
  A[/trout:init/] --> B{trout_meta exists?}
  B -->|No| C[Prompt for admin conn string]
  C --> D[Run all migrations under lock]
  D --> E[Register app + default board]
  B -->|Yes| F[Read versions, compare]
  F --> E
  E --> G[Scaffold runtime into repo]
```

The admin connection string is prompted interactively, used once, and never written to disk. The runtime login gets `SELECT`, `INSERT`, `UPDATE` on `trout_` tables (`SELECT` alone on `trout_meta` and `trout_migrations`, which only a migration writes), no DDL, and — for the app's login — `DELETE` on `trout_attachment_content` and nothing else. `/trout:grants` generates that script from the tables the migrations create, applies it on request, and checks a login against it; `/trout:status` runs the same check on every report.

### Fleet awareness

`plugin_version` and `last_seen_at` are written on app startup, to `trout_app_clients` rather than to `trout_apps`: one row per deployment, keyed by app plus a `deployment_label` set explicitly in config (`production`, `staging`, `sam-laptop`). An explicit label is the only identifier that stays stable — machine names and generated ids churn. `/trout:status` prints the fleet from those rows and flags which deployments are behind.

## Agent interface

`trout-mcp`, a Node MCP server shipped inside the plugin and registered via the plugin's `.mcp.json`. Drivers: `tedious` for SQL Server (pure JS, no ODBC install); `pg` when the Postgres dialect is wired up.

Config comes from the plugin's own settings, not the host app's `appsettings.json`: connection string, `app_slug`, default `board_slug`. The agent's connection is a separate least-privilege login from the app's.

### Tools

| Tool | Notes |
| --- | --- |
| `list_tasks` | Filter by board, status, assignee, label, updated-since |
| `get_task` | Task with comments, labels, events, attachments metadata |
| `create_task` | Title required; everything else optional. Lands in `backlog` unless a status is given; cannot be created as `done` |
| `update_task` | Any agent-owned field, including adding and removing labels; writes one event per changed field. Refuses a status change: that is `move_task` |
| `move_task` | Status change plus sort order (`position` top/bottom, or `before`/`after` a task key). Moving to `done`, or out of `done`/`cancelled`, needs an `instruction` from a person, recorded as a comment |
| `comment` | Always `actor_type = 'agent'` |
| `link_tasks` | Typed relationship: `blocks`, `duplicates`, `relates_to`. One row read from both ends, so it shows on both tasks; naming the inverse swaps the pair rather than writing a second link. `remove` takes one off, as a soft delete |
| `list_changes` | Events since a timestamp — the triage feed. Grouped by task, with comment bodies inline; defaults to everything since the last event the agent itself wrote |
| `create_release` | Label plus task keys, or the commit range to read them out of. A key with no task behind it is reported, as is one that means a task on two boards; a range with no keys in it at all is refused. A label already in use is refused unless `extend` says to add to it, and `extend` itself is refused once the release has been deployed anywhere |
| `set_release_environment` | Environment plus status, ranked by the project's pipeline. Only `deployed` counts towards the badge |
| `list_releases` | Releases newest first, with the environments each has reached and the tasks in it |
| `board_summary` | The grooming view: counts by status (every canonical one, zeros included), the untriaged inbox oldest first, what is blocked and on what, and what has stopped moving. Blocked is wider than the column — every open task either sitting in `blocked` or with a live `blocks` link from unfinished work, each with its status. Staleness is measured from the last change to the task, which a comment does not touch, so commenting on a stale task does not take it off the list |

Every write passes `app_id` implicitly from config. The agent cannot write to another app's rows; enforce this in the repository layer, not by trusting the caller.

### Triage

The handoff from humans to the agent is `needs_triage` plus new comments. `/trout:triage` runs at session start:

1. `list_changes` since the last agent event, to see what humans did while it was away.
2. Every `needs_triage` task gets a priority, labels, a board, and either promotion to `todo` or a comment explaining why not.
3. Every human comment since last run gets read and, where it implies a change the UI wouldn't allow, actioned.
4. Stale `in_progress` items get flagged.

Writes always carry `actor_type = 'agent'`, so the event log stays readable as a two-party conversation.

## Host app integration

The runtime is scaffolded into the host app by `/trout:init` and mounted with `builder.Services.AddTrout(builder.Configuration)` and `app.MapTrout("/trout")`. Configuration, the auth seam, privileged access and regeneration safety are covered in [host integration](host-integration.md).

## The board

Server-rendered Razor at `/trout/{boardSlug}`, light JS for the interactions, polling for refresh. No drag-and-drop: that affordance implies the human owns the column, and they don't.

### Look and branding

The board is its own page. `TroutShell` renders the whole document with its own inline styles and doesn't use the host app's layout. That's deliberate: the board looks the same in every app, and Trout's CSS can't clash with Bootstrap or whatever else an app ships. The catch is that it can feel like a separate product, so the host app brands it through config, not by editing templates:

```json
"Trout": {
  "Branding": {
    "LogoUrl": "/images/logo.svg",
    "LogoUrlDark": "/images/logo-dark.svg",
    "AccentColor": "#0b6fa4",
    "BackLink": { "Text": "Back to Acme", "Href": "/" }
  }
}
```

- The header already shows the app's name from `trout_apps`. The logo sits before it when one is set.
- A logo with a dark wordmark disappears on the board's dark surface, so an app that already has a
  second file names it as `LogoUrlDark` and CSS picks. One logo is used in both themes.
- The accent colour is a single CSS custom property. The palette is derived from it, and it has to pass contrast checks in both light and dark themes.
- The back link takes people back into the app. Without it, the only way out of the board is the browser's back button.
- Every field is optional. With none set, the board still looks like Trout, not an unstyled page.

Columns are the canonical statuses, with display labels from config. `needs_triage` renders as an inbox strip above the board rather than a column, since it's a handoff state rather than a stage of work.

### What humans can do

| Action | Who | Effect |
| --- | --- | --- |
| Create task | Any viewer | Lands in `needs_triage`, agent picks it up |
| Comment | Any viewer | The general-purpose channel for everything else |
| Cancel | Any viewer | Applied immediately; dead work shouldn't wait for a session |
| Approve / request changes | Privileged only | Only on `in_review`; agent shouldn't mark its own homework |
| Reopen | Privileged only | From `done` or `cancelled` |
| Attach a file | Any viewer | Subject to the size cap |

Everything else — priority, assignee, labels, dates, forward movement — is agent-owned and read-only in the UI. Where someone wants something the UI won't allow, they comment and the agent actions it at triage. Say this in the empty state, so the constraint reads as design rather than a missing feature.

Every human action writes a `trout_task_events` row with `actor_type = 'human'`. That log is also how the agent notices what changed while it was away.

### Task detail

Title, description, the metadata strip, comments in order, attachments, and the event log rendered as plain history. Agent and human comments are visually distinct. Deployment state (see next section) shows as a badge.

### API

Minimal API endpoints under the mount point, all scoped to the resolved principal's app and authorised by the configured policy:

```
GET    /trout/{board}                  board page
GET    /trout/{board}/tasks/{key}      task detail
POST   /trout/{board}/tasks            create
POST   /trout/tasks/{key}/comments     comment
POST   /trout/tasks/{key}/cancel       cancel
POST   /trout/tasks/{key}/approve          privileged
POST   /trout/tasks/{key}/request-changes  privileged
POST   /trout/tasks/{key}/reopen           privileged
POST   /trout/tasks/{key}/attachments  upload
GET    /trout/attachments/{id}         download
POST   /trout/attachments/{id}/delete  remove: uploader or privileged
```

## Releases

A release is a batch of tasks, not a task. Modelling it as extra status columns fails because status is one value and deployment isn't — a task is in staging *and* not in prod at once. Modelling it as a second board of linked cards reintroduces manual copying.

```mermaid
flowchart LR
  T1[Task 142] --> R[Release 2026.9.3]
  T2[Task 147] --> R
  T3[Task 151] --> R
  R --> E1[staging<br/>deployed]
  R --> E2[production<br/>pending]
```

A task's deployment state is **derived, never stored**: the furthest environment reached by any release containing it. The badge on a card therefore cannot drift, because there is nothing to keep in sync.

Environment lives here and nowhere else. Not on the app, not on the task.

### Who writes releases

The agent, at deploy time. It knows what shipped, so it opens a release, links every task whose `task_key` appears in the commits or PRs in range, and stamps environment rows as the deploy progresses. This is what removes the manual copying rather than merely easing it.

This only works if task keys are in the history, which is why they are mandatory in commit messages and PR titles. A commit with no key is invisible to release linking, and the task it belongs to never gets a deployment badge.

### Visibility

The releases view has its own policy and can be restricted. The derived badge on a task card is visible to everyone — "production, 12 Sep" is exactly what stakeholders open the board to find out.

### What the board shows

The derived badge on each card and task page. There is no separate releases view yet; the agent reads releases through `list_releases`.

## Attachments

Bytes go in the database, so Trout needs nothing but the database to run. The structure makes a move to blob storage a data migration, not a rewrite.

- `trout_attachments` holds metadata only, including `storage_kind` (set to `db`). Listing a task's attachments never drags megabytes through the query.
- `trout_attachment_content` holds `attachment_id` plus the bytes, and nothing else.
- Moving to blob storage means writing rows out, flipping `storage_kind`, deleting from `trout_attachment_content`. No schema change, no API change.

Types per dialect: `VARBINARY(MAX)` on SQL Server, `BYTEA` on Postgres. SQLite is not a target — a single-writer file database cannot be the shared central store the whole design rests on.

### Constraints

- Default cap 4 MB, configurable. Reject above it with a clear message.
- Stream on read with sequential access; never materialise the whole array. Writes are the other way round: an upload is buffered to the cap so the insert is one statement in the same transaction as the metadata row and the event. That trade is documented beside the code, because the cap is the thing that makes it safe.
- Allowlist content types; store the declared type but don't trust it. Serve downloads with `Content-Disposition: attachment` and a nosniff header.
- Deleting an attachment soft-deletes the metadata row and **hard-deletes** the content row. This is the one exception to never deleting, and it exists because these bytes otherwise sit in every full backup of the shared database forever. It is the only `DELETE` the app's runtime login is granted, by `/trout:grants`; without it the board still uploads and downloads and refuses only the removal, with a notice and a log line naming the grant.
