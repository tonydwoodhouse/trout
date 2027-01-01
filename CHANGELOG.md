# Changelog

All notable changes to Trout are recorded here. Trout follows
[semantic versioning](https://semver.org/). A release that needs a schema
migration says so.

## 1.2.1 - mark stripe

- **Brand**: on the dark fish (`mark.svg`, `mark-mono.svg`, both lockups and the
  social preview), the stripe now starts further from the tail, to match the
  light fish. A light stripe on a dark body looks longer than the same stripe
  the other way round. The stripe keeps its width, and the light fish, the
  favicons and the plugin icon are unchanged.

No schema change and no board change. Schema version 3.

## 1.2.0 - dependency updates

- **Node.js 22.12 or later** is now required. Node 20 reached end of life in
  April 2026, the security fixes in `tedious` 20 need Node 22, and
  `@hono/node-server`, which the MCP SDK uses, needs 22.12. CI runs the unit
  tests on Node 22 and 24.
- **Dependencies**: `tedious` 20.6, `@modelcontextprotocol/sdk` 1.32 and `zod`
  4.6.7, plus updated indirect dependencies. `npm audit` reports no
  vulnerabilities.
- **CI**: `actions/checkout` and `actions/setup-node` v7, `actions/setup-dotnet`
  v6.
- **Scripts**: the scripts now run when they're started through a
  symlinked path, such as the macOS temporary folder, instead of exiting
  silently, and importing their helpers from code read on stdin no longer
  throws. `scripts/screenshot-board.mjs` always writes to its own database,
  even when the connection string names none, and
  `scripts/brand/social-preview.mjs` runs from a path that contains spaces.

No schema change and no board change. Schema version 3.

## 1.1.0 - brand and landing page

- **Brand assets** in `brand/`: the mark in colour and mono, light and dark, the
  wordmark and header lockups (outlined from Selawik Bold, credited in
  `brand/README.md`), the favicon set, the social preview, and `tokens.json`, which holds every brand
  colour, type size, radius and spacing value. `npm run brand` renders the PNGs
  from the SVGs and writes the tokens as CSS; tests check the assets against the
  tokens and the colours for contrast.
- **Plugin icon**: `.claude-plugin/icon.png`, the 512 px app tile.
- **Landing page** in `site/`, published at
  [tonydwoodhouse.github.io/trout](https://tonydwoodhouse.github.io/trout/): a
  static page with no external requests, in light and dark, with board captures
  taken by `scripts/screenshot-board.mjs` from a seeded board.
- **CI**: a Pages workflow that deploys `site/` and fails a pull request whose
  page scores under 90 for accessibility in Lighthouse, in either colour scheme.

No schema change, no runtime or board change, and no new runtime dependencies.
Schema version 3.

## 1.0.0 - first public release

- **Shared task database** on SQL Server, with the migration runner, version-skew
  protocol and fleet view (`/trout:init`, `/trout:migrate`, `/trout:status`,
  `/trout:grants`).
- **trout-mcp**: `list_tasks`, `get_task`, `create_task`, `update_task`,
  `move_task`, `comment`, `link_tasks`, `list_changes`, `board_summary`,
  `create_release`, `set_release_environment` and `list_releases`.
- **ASP.NET Core board**, scaffolded into the host app: columns, the triage inbox,
  task pages, the six human actions, config-driven branding and attachments.
- **Releases** linked from commit ranges, with a derived deployment badge.
- **Skills** for triage, grooming and releases, `/trout:triage`, and
  `/trout:upgrade` with hash-checked regeneration.

Schema version 3.
