---
description: Catch up on the trout board — read what people did while you were away, then clear the needs_triage inbox.
argument-hint: "[board slug]"
allowed-tools: Bash, Skill
---

# /trout:triage

The first thing to run in a working session. There are no notifications in
trout, so this is how the agent finds out what happened on the board while it
was away.

## Run it

1. Check the plugin and the database agree, and see the shape of the board:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/trout.mjs" status
   ```

   A deployment sitting on an old plugin version is the thing most likely to
   explain odd behaviour, and `WRITES REFUSED` here means the rest of this
   command cannot do anything until the plugin is upgraded.

2. Then follow the **`trout:triage` skill**, which is the procedure itself:
   `list_changes` since the last event the agent wrote, `board_summary`, and
   then the four passes — the inbox, the comments, anything a person asked to be
   closed or reopened, and the stale and blocked work.

If `$1` names a board, pass it as the `board` argument to `list_changes` and
`board_summary`. With one board per app there is nothing to pass.

## What it is for

`needs_triage` is the handoff state: work a person filed that nobody has looked
at yet. Work the agent files lands in `backlog`, because it has already been
triaged.

The board deliberately will not let people set a priority, an assignee, a label
or a date — those are agent-owned, and the board says so in its empty state.
What people do instead is comment, and this is where those comments get
actioned. An unanswered comment is the failure this whole loop exists to
prevent.

## What it will not do

- **Move anything to `done`, or reopen anything.** `move_task` refuses without an
  `instruction` naming who asked and what they said. Normally a privileged
  person approves from `in_review` and reopens from the board. If someone in
  this session has told you to, pass their words verbatim; never write the
  instruction yourself.
- **Migrate anything.** If `status` lists pending migrations, that is
  `/trout:migrate`, with its own confirmation naming every app that shares the
  database.
