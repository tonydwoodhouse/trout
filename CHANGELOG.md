# Changelog

All notable changes to Trout are recorded here. Trout follows
[semantic versioning](https://semver.org/). A release that needs a schema
migration says so.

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
