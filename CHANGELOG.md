# Changelog

All notable changes to Trout are recorded here. Trout follows
[semantic versioning](https://semver.org/). A release that needs a schema
migration says so.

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
