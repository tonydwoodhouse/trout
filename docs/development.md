# Development

## Layout

```
trout/
  .claude-plugin/      plugin.json, marketplace.json (the repo is its own marketplace)
  .mcp.json            trout-mcp registration
  commands/            init, migrate, status, grants, triage, upgrade
  skills/              triage, grooming, releases
  mcp/src/             trout-mcp: index (stdio entry), session, server (the tools)
  lib/                 ids, version skew, config, dialects, migration runner,
                       repository, scaffolder, grants, release pipeline
  sql/
    sqlserver/         000_bootstrap.sql, 001_init.sql, 002_..., 003_...
    postgres/          the same numbering and semantics
  templates/aspnet/    Trout/*.cs, Trout/Components/*.razor, Trout/App/ (written once)
  scripts/             trout.mjs (the CLI) and seed.mjs (a demo board)
  test/                unit tests, plus integration suites that want a real SQL Server
  docs/
```

### Where the board's parts live

| File | What it holds |
| --- | --- |
| `TroutEndpoints.cs` | `MapTrout`, the two pages and the six actions. Every POST validates its token and answers 303 |
| `TroutRepository.cs` | Every query and every write, parameterised and scoped by `app_id` |
| `TroutViews.cs` | What the page may offer this person on this task, and the fixed list of things it may say happened |
| `TroutBranding.cs` | The logo, the back link, and the palette derived from one accent colour |
| `TroutStyles.cs` | The inlined stylesheet and the board's only script |
| `Components/` | The shell, the board, the task page, the card and the form |
| `App/` | The app's own resolver. Written once, never regenerated |

## Tests

```bash
npm install

# unit tests need nothing
npm test

# the integration suites want a real SQL Server: the locking and type behaviour
# is what is being tested, so an in-memory fake would not test it
docker compose up -d
TROUT_TEST_CONNECTION="Server=localhost,14330;Database=master;User ID=sa;Password=Trout_Dev_2026!;Encrypt=true;TrustServerCertificate=true" npm test
```

In PowerShell, set the variable first:

```powershell
$env:TROUT_TEST_CONNECTION = "Server=localhost,14330;Database=master;User ID=sa;Password=Trout_Dev_2026!;Encrypt=true;TrustServerCertificate=true"
npm test
```

Each integration suite creates and drops its own database, so it never touches a
real task database. `TROUT_TEST_DOTNET=1` also runs the suites that scaffold a
throwaway net8.0 web project, run it against the test database behind a stub
sign-in, and drive it over HTTP. They need the .NET SDK and a package restore.

| Suite | Covers |
| --- | --- |
| `unit.test.mjs`, `mcp.unit.test.mjs` | Ids, skew, config, key extraction and pipeline ranks; the tool surface and the unconfigured server |
| `scaffold.test.mjs` | Rendering, content-hash rules, the appsettings section, the role-claim verdict; with `TROUT_TEST_DOTNET=1`, a `-warnaserror` build |
| `database.integration.test.mjs` | Schema creation, idempotent init, a second app registering, app isolation |
| `mcp.integration.test.mjs` | The task tools end to end, and the rules the agent is held to |
| `board.integration.test.mjs` | The board's actions and the triage feed |
| `attachments.integration.test.mjs` | Upload, download, the cap, the allowlist, removal and the missing-grant case |
| `releases.integration.test.mjs` | Releases from commits, environments, rollbacks and the derived badge |
| `skills.integration.test.mjs` | Links on both tasks, a full triage inbox, and `upgrade` refusing an edited file |

## The CLI

```bash
node scripts/trout.mjs init --app-slug acme --app-name Acme \
  --key-prefix ACME --deployment-label sam-laptop \
  --connection "<runtime connection string>" --host-repo ../acme-web

node scripts/trout.mjs scaffold --dry-run   # re-run only the scaffold
node scripts/trout.mjs upgrade --dry-run    # the same, plus the schema check; exits 3 on a refusal
node scripts/trout.mjs status

node scripts/trout.mjs grants --login trout_app --kind app
node scripts/trout.mjs grants --login trout_app --kind app --apply
node scripts/trout.mjs grants --check --kind app --connection "<app connection string>"

# migrate connects as admin, dry run included: prompted for on a terminal,
# otherwise pass --admin-connection or set TROUT_ADMIN_CONNECTION
node scripts/trout.mjs migrate --dry-run

# a demo board: two dozen tasks across every status, comments from both sides,
# two releases behind the badge, and the link cases grooming looks for
node scripts/seed.mjs [--connection "<cs>"] [--app-slug demo] [--reset]
```

## Working on Trout itself

Load the checkout as a plugin for one session, from a host repo:

```bash
claude --plugin-dir <path to this repo>
```

With this repo opened as an ordinary project, Claude Code picks up `.mcp.json` but
never sets `CLAUDE_PLUGIN_ROOT`, which is only set for loaded plugins. The path then
resolves wrong and `trout` shows as "connection closed". Either use
`--plugin-dir .`, or register a local-scope server with an absolute path:

```bash
claude mcp add trout-dev --scope local -- node "$PWD/mcp/src/index.mjs"
```

Add `-e TROUT_CONFIG=<path>` to point it at a config file of your choosing.

## Releasing

1. Bump `version` in `package.json` and `.claude-plugin/plugin.json` together.
   `lib/version.mjs` reads `package.json`, and Claude Code compares `plugin.json`.
   Do not set a version in `marketplace.json` as well.
2. Add an entry to `CHANGELOG.md`.
3. Tag the release (`v1.2.0`) and push. Users update with
   `/plugin marketplace update trout`.
4. If the release includes a migration, say so in the changelog. Hosts need
   `/trout:migrate` once per database, and then `/trout:upgrade` per host repo.
