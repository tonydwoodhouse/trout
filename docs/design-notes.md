# Design notes

Why Trout works the way it does, grouped by topic. Each note is a decision that
was argued out, with the reason it went the way it did. Read the reason before
proposing an alternative. Most of them exist because the obvious version broke
something.

## The shape of the thing

| Decision | Choice | Why |
| --- | --- | --- |
| Deployment model | One central database; the UI and API are scaffolded into each app | Apps cannot each own migrations for a shared store, and cross-app reporting needs one store |
| Implementation | Node scripts and SQL files in the plugin, no NuGet package | Keeps the plugin stack-agnostic, so a non-.NET host is a new template set rather than a rewrite |
| Node for the MCP server | `tedious` is pure JavaScript | `pyodbc` needs an ODBC driver on every machine. Removing install friction is what a plugin is for |
| Board audience | A team and its stakeholders, behind the host's existing auth | Not a public feature-request board |
| Human write access | Create, comment, attach, cancel, approve or request changes, reopen | The agent owns forward movement; people own the judgement calls |
| Status vocabulary | A fixed canonical set with per-app display labels | Cross-app reporting dies if every app invents its own statuses |
| UI | Server-rendered Razor with light JavaScript | No node build step inside a .NET app |
| Realtime | Polling | A handful of viewers does not justify SignalR |
| Notifications | None; the agent triages at session start | Keeps Trout self-contained |
| No drag and drop | Cards cannot be dragged between columns | The affordance implies the human owns the column, and they don't |
| SQLite | Not a target | A single-writer file database cannot be a shared central store |

## Identity and keys

- **Hash primary keys, readable keys beside them.** Every row's key is 12
  characters of base32 from a CSPRNG, never content-derived, because sequential ids
  collide when agents write concurrently. People see `<prefix>-<n>` (`ACME-142`),
  minted from `trout_boards.next_key_seq` under an update lock and unique per board.
- **The app slug is chosen by a person and committed to config.** Generated ids
  would fragment reporting across environments.
- **Deployments have an explicit label.** `trout_app_clients` holds one row per
  app and `deployment_label`, because staging and production must report their
  versions separately, and machine names churn.
- **One shared task database for every environment, with no guard.** The accepted
  cost is that test tasks filed from a developer machine land on the live board.
  They get cancelled at triage.

## Schema rules

- **Soft delete everywhere, with one exception.** Rows get `deleted_at`, and the
  runtime logins have no `DELETE`. The exception is attachment bytes, which are
  hard-deleted so that every full backup of the shared database does not carry
  them forever.
- **Removing a label or a link is a soft delete on the join row.**
  `002_soft_delete_joins.sql` put `deleted_at` on both join tables. Without it, a
  label once added could never come off. Re-adding clears `deleted_at` on the row
  that is already there.
- **Unknown enum values never throw.** Nothing constrains `status` or `priority`
  in the schema. A client meeting a value it does not recognise renders the raw
  string and refuses to write that row, with an explanation.
- **`sort_order` is a float**, so reordering is one update, not a renumber. New
  tasks default to `Date.now()`, so they sort after old ones.
- **Whole numbers over 2³¹ bind as `Float` in the SQL Server dialect.** `tedious`
  infers a 32-bit `Int` for every whole number and rejects `Date.now()` before it
  reaches the server. `Float` is exact to 2⁵³ and matches the column. The fix is in
  the dialect layer because any large whole number fails the same way.
- **One JSON column for per-app custom fields, and the agent writes it only on
  request.** It is cheap to have now and impossible to retrofit, and left
  unwatched it turns into a shadow schema.
- **`app_id` is on every table, including comments and events.** It is
  denormalised on purpose, so scoping by app never needs a three-table join.

## Migrations and version skew

- **Additive only.** New nullable columns, new tables and new indexes. Never a
  rename, a drop or a type narrowing, because a drop breaks apps still running last
  quarter's scaffold.
- **Never automatic.** Migrations run from `/trout:migrate` alone, never on app
  startup, and never because `/trout:init` found an existing database. Otherwise
  any developer with DDL rights silently migrates the whole fleet.
- **Locked, transactional and confirmed.** The run holds `sp_getapplock`, each file
  applies in a transaction with its record, and every affected app is named back
  for confirmation first.
- **An applied migration is history.** Its checksum is recorded, and a file that
  changed after being applied is refused. Add a new numbered file instead. The one allowance is a comment-only rewording: `lib/migrate.mjs` lists
  the superseded checksum, checked to differ in comments alone, so databases that
  recorded the old text still match.
- **`min_client_version` is raised by hand.** It is the lever for the rare
  breaking change. Clients below it refuse writes and keep reading. Clients below
  `schema_version` warn and keep working.
- **The skew check runs on every write**, not once at startup, because the minimum
  can be raised while a session is open. The heartbeat is written regardless,
  because that is how `/trout:status` finds the clients that are behind.
- **`trout_meta` and `trout_migrations` are read-only at runtime.** Only a
  migration writes them, under the separate DDL login. A runtime login that cannot
  write `trout_meta` cannot claim a migration it has not run.

## Configuration

- **One config file per project, outside every repository.** It lives at
  `~/.trout/projects/<project>-<hash of its path>.json`. It holds a connection
  string and a deployment label, which belong to a person and a machine rather than
  to the repo. Keying it by path means one plugin install serves any number of host
  apps. The CLI and trout-mcp both find the project from their working directory.
  `TROUT_CONFIG` names a file outright.
- **A missing config does not stop the MCP server.** It starts, and every tool says
  to run `/trout:init`. Otherwise Claude Code would report a bare "connection
  closed".
- **`.gitattributes` stores and checks out everything as LF**, so a contributor's
  `core.autocrlf` does not decide what the shipped templates look like. The
  scaffold's content hashes normalise line endings and the BOM anyway.

## What the agent may do

- **The agent never marks its own homework.** It moves a task to `done`, or out of
  `done` or `cancelled`, only on an explicit instruction from a person. `move_task`
  refuses without an `instruction` saying who asked and what they said, and records
  it as a comment in the same transaction. The server's instructions tell the agent
  never to invent or infer one. Cancelling needs no instruction, because test tasks
  get cancelled at triage.
- **Tasks the agent files land in `backlog`.** `needs_triage` is the handoff state
  for work people file; work the agent files has already been triaged.
- **`update_task` refuses a status change**, which belongs to `move_task`, so
  `started_at`, `completed_at` and the approval rule stay in one place.
- **One event per changed field**, in the transaction that changes it. A no-op
  update writes nothing.
- **Comments do not touch the task row.** That means a comment is still allowed on a
  row this build cannot read, and it means comments do not reset staleness (see
  below).
- **Assignees must already be principals.** The host app upserts people as they
  open the board, so the agent can only assign someone who has used it once.
- **App scoping is enforced in the repository layer**, never by trusting the
  caller.
- **One connection, one queue.** `tedious` runs one request at a time, so tool calls
  are serialised, and the connection reopens after a drop.

## The triage feed

- **`list_changes` defaults to everything since the last event the agent wrote**,
  filtered to people. That is exactly "what happened while I was away". Comment
  bodies travel with the events, so triage reads what people said without calling
  `get_task` for each.
- **It pages by a cursor of (timestamp, event id), not by a timestamp.** Timestamps
  are stored to the millisecond and a burst of writes shares one, so a time-only
  cursor would silently drop whatever else landed in the last millisecond returned.
  `since` stays inclusive.

## Links

- **A link is one row, not two.** `(task_id, related_task_id, link_type)` is the
  key and every reader unions both directions. Naming the inverse (`blocked_by`,
  `duplicated_by`) swaps the pair rather than writing a second row. Two rows for one
  fact is how a link comes off one task and stays on the other.
- **A symmetric pair is stored in order.** `relates_to` is written with the lower
  `task_id` first, so one pair is one row found by one lookup. Looking for the pair
  and then its reverse would let two agents linking the same pair in opposite
  directions each hold the range lock the other is waiting on.
- **Both tasks get an event, phrased from their own side.** "duplicates ACME-3" on
  one, "duplicated by ACME-8" on the other, because a link somebody did not expect
  must be answerable on whichever task they opened.
- **`get_task` names the relation from this task's side**, as well as the stored
  type and direction.
- **A link to a deleted task is not returned.** The link row is untouched, because
  unlinking is the deliberate act and deleting a task is not.
- **A link does not touch `updated_at`**, as a comment does not: a link is a change
  to the pair, not to the task.

## Grooming and staleness

- **Staleness is measured from `updated_at`, which comments and links do not
  touch.** A task people are still discussing that nobody has acted on is exactly
  the one worth surfacing. A comment alone does not take a task off the stale list;
  a real change does.
- **`board_summary`'s blocked list is wider than the blocked column.** It lists
  every open task that is either in `blocked` or has a live `blocks` link from
  unfinished work, each with its status. The column alone misses a `todo` task
  nobody can start; the links alone miss a task parked in `blocked` with nothing
  linked. A task still in `blocked` behind a finished blocker is listed with that
  blocker named, because it wants unblocking.
- **Every canonical status is counted, zeros included.** "todo: 0" says something,
  while a missing key says nothing.
- **A skill holds the procedure; a command is the way in.** `/trout:triage` runs
  `status` and then follows the `triage` skill, so the procedure is not written
  twice. Skills also trigger without a command.

## The board and its actions

- **The six actions are ordinary form posts, each with an antiforgery token, and
  each answers 303.** The board is a cookie-authenticated page that takes POSTs.
  Without a token another site could act as whoever is signed in, and the 303 means
  a refresh cannot repeat an action. Tokens are validated in the endpoints, so
  mounting stays a single line.
- **Nothing depends on JavaScript.** The script adds polling and the cancel
  confirmation and nothing else, so a host with a strict content security policy
  loses those and keeps a working board.
- **Approve, request changes, reopen and cancel are buttons that belong to the
  comment form**, through the `form` attribute and `formaction`. Requesting changes
  without saying what to change leaves the agent nothing to act on, so the note
  travels with whichever action is chosen. The actions that need no note carry
  `formnovalidate`.
- **What the page says happened is a code in the query string**, looked up against
  a fixed list, never the message itself. A code this build does not know shows
  nothing.
- **Privilege is checked in the handler**, with the same policy evaluated
  imperatively, so the page can say *why* approve is unavailable instead of bouncing
  to the host's access-denied page.
- **The status is re-read under an update lock inside the transaction**, so a task
  the agent moved while the page was open is not approved out from under it.
- **Cancelling finished work is refused.** Finished work that should be undone is a
  reopen, which is a privileged decision.
- **Polling reloads only an idle page**: never while a field is focused, holds text
  or has a file chosen. Losing a half-written comment is worse than a stale card.
- **The accent colour is derived, not used raw.** A brand colour is picked to look
  right on the app's pages, not to be readable as link text on the board's two
  backgrounds. It is also inlined into a `<style>` block, where the configured
  string itself could be script.

## Attachments

- **Bytes in the database, metadata split from content.** Trout needs no blob store
  to run, and moving to one later means writing the rows out, flipping
  `storage_kind` and deleting from `trout_attachment_content`, with no schema or API
  change.
- **The cap is enforced three times**: the request body limit is set per request
  from config (so a change takes effect without a restart), the posted length is
  checked, and the copy into memory stops at the cap whatever length was claimed.
- **Uploads are buffered to the cap; downloads stream.** One `byte[]` per upload in
  flight keeps the insert a single parameterised statement in the same transaction
  as the metadata row and the event. Downloads use a sequential-access reader copied
  straight into the response. A much larger cap is the point to stream uploads too,
  or to move the bytes out of the database.
- **The declared content type is trusted by nothing.** It is allowlisted on the way
  in and re-checked on the way out, and anything scriptable is served as
  `application/octet-stream`. Downloads carry `Content-Disposition: attachment`,
  `nosniff` and `no-store`. Filenames are reduced to their last segment and sent as
  both an ASCII fallback and RFC 5987.
- **Whoever attached a file, or a privileged person, may remove it.** The bytes do
  not come back, so removal is not offered to a bystander. The metadata row stays,
  soft-deleted, so the history still reads.

## Releases

- **A release is a batch of tasks, and deployment state is derived.** Status is one
  value and deployment is not: a task can be in staging and not in production at the
  same time. The badge is the furthest environment reached by any release containing
  the task, computed at read time, so it cannot drift.
- **`pipeline_rank` decides "furthest", once.** The order of environments differs
  per app, and the database cannot know it, so the rank is computed from the
  project's `environments` config when the row is written. Every reader takes the
  maximum and needs no list of environment names. An environment the pipeline does
  not name ranks 0: off the pipeline, not past the end of it.
- **Linking matches the literal task key, scoped to this app's prefixes**, so
  another system's `JIRA-9` in a merge message is not mistaken for one of ours. A
  padded `ACME-0142` is read as `ACME-142`.
- **A key with no task behind it is reported, not thrown.** One stale key must not
  cost the whole release.
- **A commit range with no keys at all is refused.** It is the case the scheme
  exists to catch: work shipping invisibly.
- **A label already in use is refused unless `extend` says otherwise**, and the
  lookup holds a range lock so two agents cannot both create it. `extend` is refused
  once the release has been deployed anywhere, because work added afterwards would
  wear a badge for a build it was never in.
- **Reaching or leaving an environment writes an event on every task in the
  release**, only on a change. A rollback is recorded as the removal of an
  environment, and a redeploy after a rollback takes the date it actually landed.

## Regeneration and upgrades

- **Generated files are copied into each repo, so every one is headed "do not
  hand-edit" and hashed.** A re-scaffold regenerates untouched files and refuses
  edited ones. App-owned files are written once.
- **A refused upgrade is an exit code** (3), naming each refused file. A line
  among the successes is information nobody reads.
- **The manifest keeps the version the files are really on** while anything is
  refused, and records the version the run was aiming for.
- **A file the new build no longer generates is named on every run until it is
  deleted.** Nothing in Trout deletes files, and a generated `.cs` file left in a
  web project is still compiled.
- **The upgrade never writes to the database.** Updating one repo's files must never
  migrate a shared fleet.
- **The plugin version is kept in step** in `package.json` and `plugin.json`, and
  stamped into every scaffold manifest and heartbeat, because the fleet view exists to tell one deployment's build
  from another's.

## Dialects

- **Migrations are plain numbered SQL files, one directory per dialect**, with the
  same numbering and semantics. There is no ORM and no generated DDL, and the
  dialect differences live in the files rather than in the runner.
- **Row locks and the migration lock go through the dialect** (`lockedSelect`,
  `sp_getapplock` or `pg_advisory_lock`), and parameters are written `@name` in both,
  so the Postgres port stays a port.

## Known limitations

- The action routes carry a task key and no board, so a key that exists on two
  boards in one app is refused rather than guessed at. That cannot happen with one
  board per app. A second board makes it reachable, and the fix is to put the board
  back in the path.
- A board whose slug is literally `tasks` would collide with `/trout/tasks/{key}/…`
  on a GET. Nothing prevents naming one that today.
- The Postgres dialect exists at the schema level only; `lib/dialects/postgres.mjs`
  throws on connect until the `pg` driver is wired in.
