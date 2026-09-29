---
description: Report the trout schema version, version skew, pending migrations, the app fleet, board counts and recent releases.
argument-hint: "[--json]"
allowed-tools: Bash
---

# /trout:status

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/trout.mjs" status
```

Add `--json` when you want to read it rather than show it.

## What it tells you

- **Which project it is reporting on, and which config file it read.** One plugin
  install carries one config per project, so this is the first thing to check when
  the answer looks like another app's.
- **Schema version** and **`min_client_version`** as recorded in the database, which
  is the authority.
- **Skew** for this build: `refuse` below `min_client_version` (writes are refused,
  the plugin needs upgrading), `warn` below `schema_version` (still safe), `ok`.
- **Pending migrations** this build carries that the database has not got.
- **The fleet** — one row per deployment from `trout_app_clients`, keyed by app plus
  an explicit `deployment_label`, flagging which deployments are behind this build.
- **Board counts** by status.
- **Releases** — the last five, with the tasks in each and how far each has got. The
  deployment badge on a card is derived from these rows and from nothing else, so a
  deploy nobody opened a release for is work that shipped invisibly, and this is
  where that shows. It also notes environment rows ranked under an older
  `environments` order than the one configured now: the rank is written when the
  row is written, so older releases keep the order they shipped under.
- **Approver role** — per app deployment, whether the privileged role claim is
  actually arriving in its users' tokens: `ok`, `FIX` (people have signed in but the
  claim or the `Trout.Approver` value is missing, and what that leaves the allowlist
  doing), or nothing yet because nobody has opened the board. Reported by the
  scaffolded app into `trout_app_clients` (schema 3), once a minute.

Run it at the start of a working session, before `/trout:triage`. A deployment
sitting on an old plugin version is the thing most likely to explain odd behaviour.
