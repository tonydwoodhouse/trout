# Trout

[![CI](https://github.com/tonydwoodhouse/trout/actions/workflows/ci.yml/badge.svg)](https://github.com/tonydwoodhouse/trout/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Task Routing**: a Claude Code plugin that puts an agent-maintained task board
inside your web app.

See it at [tonydwoodhouse.github.io/trout](https://tonydwoodhouse.github.io/trout/).

Your team files work, comments and approves on a board that lives in your own
ASP.NET app, behind your existing sign-in. Claude does everything else: it triages
the inbox, sets priority and labels, links duplicates and blockers, moves the work
along, and records what shipped where. Tasks live in one shared SQL database, so
every app that installs Trout reports into the same place.

```
/plugin marketplace add tonydwoodhouse/trout
/plugin install trout@trout
```

## Why

Most agent task trackers are either local (markdown or git files for one
developer) or visualise Claude's own session. Trout is built for a team that
ships a product:

- **The board is where your stakeholders already are.** It is scaffolded into the
  host app and uses its authentication, so there is no new product to sign up for
  and no data leaves your infrastructure.
- **The agent owns the bookkeeping; people own the judgement calls.** People can
  file, comment, attach, cancel, approve, request changes and reopen. Priority,
  assignee, labels, dates and moving work forward belong to the agent, and the UI
  says so, so nobody spends a morning dragging cards around.
- **Releases are first-class.** At deploy time the agent reads the task keys out
  of the commit range, opens a release and stamps each environment as the deploy
  reaches it. Every card shows the furthest environment its work has reached, and
  that state is derived rather than stored, so it cannot drift.
- **One database for every app.** Every table carries `app_id`, the schema has a
  version-skew protocol, and migrations are additive and only ever run explicitly,
  so one app upgrading can never break another.

## How it fits together

```mermaid
flowchart LR
  CC[Claude Code] --> MCP[trout-mcp<br/>Node, stdio]
  MCP --> DB[(Shared task DB<br/>SQL Server)]
  APP[Your ASP.NET app<br/>scaffolded board] --> DB
  TEAM[Your team] --> APP
```

Trout has two halves that share one schema and never call each other:

1. **The scaffolded runtime.** `/trout:init` generates C# and Razor files into
   your web project: minimal API endpoints, server-rendered board and task pages,
   and a repository class. You mount it with two lines in `Program.cs`. It runs in
   production with your app.
2. **The agent interface.** `trout-mcp` is a Node MCP server that Claude Code
   starts locally, pointed at the same database with its own least-privilege
   login. The skills and commands drive the agent through it.

## Requirements

- Claude Code
- Node.js 22.12 or later, for the MCP server and the CLI
- SQL Server or Azure SQL (tested against SQL Server 2022): one database that
  every host app shares
- An ASP.NET Core app targeting **net8.0 or later** to host the board. It must
  already authenticate its users, with Entra ID or any cookie or OIDC scheme.

## What this plugin runs

Plugins run with your user's permissions, so here is everything Trout does on
your machine and your network:

| Component | What it runs | What it touches |
| --- | --- | --- |
| MCP server | `node ${CLAUDE_PLUGIN_ROOT}/mcp/src/index.mjs`, over stdio | Your task database, over TDS (SQL Server) only |
| Commands | `node ${CLAUDE_PLUGIN_ROOT}/scripts/trout.mjs <command>` | The task database; files under `Trout/` in your web project; `appsettings.Development.json` (a `Trout` section, written once) |
| Config | none | `~/.trout/projects/<project>-<hash>.json`: the runtime connection string and a deployment label. It sits outside every repository |
| Hooks | none | none |

Trout makes no HTTP calls and sends no telemetry. An admin connection string
(needed only to create or migrate the schema) is prompted for, used once, and never
written to disk.

## Getting started

1. **Install the plugin** (the two commands at the top), then install its
   dependencies once. Claude Code does not run `npm install` for plugins:

   ```bash
   cd "<the plugin's install directory, shown under /plugin>"
   npm install
   ```

2. **Initialise a host app.** Open Claude Code in your web app's repository and run
   `/trout:init`. It asks for an app slug, a key prefix (the `ACME` in `ACME-142`),
   a deployment label and the runtime connection string. On an empty database it
   also asks for an admin connection string and creates the schema. It scaffolds
   the runtime, writes the config and prints what is still to do in your app:
   usually the two `Program.cs` lines, the connection string secret and the
   database grants.

   ```csharp
   builder.Services.AddTrout(builder.Configuration);
   // ...
   app.MapTrout("/trout");
   ```

3. **Grant the logins.** `/trout:grants` prints, applies or checks the exact
   grants the app's and the agent's logins need.

4. **Restart Claude Code**, so trout-mcp picks up the config, then run
   `/trout:status` to see the schema, the fleet and the grants in one report.

5. **Use it.** Start sessions with `/trout:triage`. Ask Claude to "groom the
   backlog" or tell it "we're deploying", and the grooming and releases skills take
   it from there.

To try Trout without installing it, run `claude --plugin-dir <path to this repo>`
from the host repo.

## Commands

| Command | What it does |
| --- | --- |
| `/trout:init` | Creates or joins the database, registers the app, board and deployment, scaffolds the runtime and writes the config |
| `/trout:status` | Schema and client versions, every deployment in the fleet and whether it is behind, role-claim health and grants |
| `/trout:migrate` | Applies pending migrations under a lock, after naming every app the change affects and asking for confirmation |
| `/trout:grants` | Prints, applies (`--apply`) or checks (`--check`) the grants for the app or agent login |
| `/trout:triage` | The start-of-session catch-up: what people did while the agent was away, then the inbox |
| `/trout:upgrade` | Moves a host app's generated files onto this build. It refuses to overwrite a file edited locally, and exits 3 naming it |

## Skills

- **triage**: reads what changed, clears `needs_triage`, actions comments that ask
  for something the UI will not allow, and flags stale work.
- **grooming**: duplicates, blockers, stale and unprioritised work, from
  `board_summary`.
- **releases**: opens a release from a commit range, stamps environments and
  handles rollbacks.

The skills also trigger without a command: "what changed on the board", "groom the
backlog", "we're deploying to staging".

## MCP tools

`list_tasks`, `get_task`, `create_task`, `update_task`, `move_task`, `comment`,
`link_tasks`, `list_changes`, `board_summary`, `create_release`,
`set_release_environment`, `list_releases`.

Every write is scoped to the configured app in the repository layer, and every
change to a task writes an event row in the same transaction. The agent cannot move
a task to `done`, or out of `done` or `cancelled`, unless a person has told it to.
The instruction is recorded on the task as a comment.

## The board

Columns are the canonical statuses (`backlog`, `todo`, `in_progress`, `blocked`,
`in_review`, `done`, `cancelled`), with display labels from config. `needs_triage`
is an inbox strip above them. The board is server-rendered Razor with inline styles
and one small script for polling. It works with JavaScript off, has no drag and
drop, and its CSS cannot clash with the host's.

You can brand it from `appsettings` without editing the templates:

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

The accent colour is adjusted until it clears WCAG AA contrast in both the light
and dark themes.

## Things that are load-bearing

- **Task keys go in commit messages and PR titles.** Release linking matches on
  the literal key, so a commit without one is invisible at deploy time.
- **Migrations are additive and never automatic.** `/trout:init` creates a schema
  in an empty database. Only `/trout:migrate` changes a shared one.
- **`min_client_version` is raised by hand.** It is the lever for the rare breaking
  change: clients below it refuse writes.
- **Unknown statuses never throw.** An older client renders the raw value and
  leaves the row alone.
- **The config never goes in a repository**, because it holds a connection string.

## Documentation

- [Architecture](docs/architecture.md): the schema, version skew, the agent
  interface, the board, releases and attachments
- [Host integration](docs/host-integration.md): configuration, authentication and
  privileged access, branding, and upgrading a host
- [Design notes](docs/design-notes.md): why things are the way they are, topic by
  topic
- [Development](docs/development.md): the repository layout, running the tests,
  and working on Trout itself
- [Security](SECURITY.md): what Trout runs, and how to report a vulnerability

## Status and roadmap

Trout 1.0 supports SQL Server (and Azure SQL) with ASP.NET Core hosts. See
[CHANGELOG.md](CHANGELOG.md) for releases.

Next up:

- **Easier to try.** A one-command local demo with a seeded board, so you can see
  Trout working before wiring it into an app.
- **Postgres.** The schema is already ported; the dialect is being wired up.
- **More host stacks.** A shared board front end with thin adapters per stack,
  starting with Node (NestJS), then Python (FastAPI).
- **A standalone board app** for teams whose app can't host the board itself.

## Contributing

Issues, ideas and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md)
and the [code of conduct](CODE_OF_CONDUCT.md). Report security issues privately,
as described in [SECURITY.md](SECURITY.md).

For maintainers: the repository's social preview image is
`brand/social-preview.png`. GitHub has no file setting for it, so it is uploaded
by hand in the repository settings whenever it changes.

## License

[MIT](LICENSE)
