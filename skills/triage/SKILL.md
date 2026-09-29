---
name: triage
description: "Catch up on a trout task board and action what people did while the agent was away. Use at the start of a working session, or when asked to triage, to catch up on the board, to check what changed, or to deal with the inbox. Reads list_changes and every needs_triage task, then prioritises, labels, promotes or explains."
---

# Triage

The handoff from humans to the agent. There are no notifications in trout, so
everything people did while you were away is waiting in two places: the event
log, and the `needs_triage` column. Triage is reading both and leaving nothing
unanswered.

Run it at the start of a session, before doing any work on the board.

## Before anything else

`list_changes` with no arguments. It defaults to everything since the last event
**you** wrote, which is exactly "what happened while I was away", grouped by task
with comment bodies inline — so there is no need to `get_task` each one to find
out what somebody said.

If the result says `truncated`, carry on with its `next_cursor` rather than a
`since` timestamp. Timestamps are stored to the millisecond and a burst of writes
shares one, so paging by time silently drops whatever else landed in the last
millisecond you read.

Then `board_summary` for the shape of the board: the inbox oldest first, what is
blocked and on what, and what has stopped moving.

## The four passes

### 1. Every `needs_triage` task

`needs_triage` is the handoff state: work a person filed that nobody has looked
at. Tasks you file yourself land in `backlog`, because work the agent files has
already been triaged.

Each one gets:

- **a priority** — `none` is not a decision, it is the absence of one;
- **labels** — naming a label that does not exist creates it on the board;
- **the right board**, if the app has more than one;
- **and either promotion to `todo`, or a comment saying why not.**

Never leave one sitting. A task that is not ready to work on is a task that
needs a comment explaining what is missing, and it stays in the inbox until the
answer arrives.

Two cases worth naming:

- **A duplicate.** Link it (`link_tasks` with `duplicates`), say so in a comment,
  and cancel the copy. One link shows on both tasks, so the person who filed the
  copy can see where their report went.
- **A test task from a developer machine.** Every environment shares one task
  database, deliberately and with no guard, so this is expected rather than a
  fault. Cancel it. Cancelling needs no instruction from anybody.

### 2. Every human comment since last run

Read all of them. Where one implies a change the board's UI would not let a
person make — a priority, an assignee, a label, a date, a move up the board —
make it, and reply saying you did. That is the whole reason the constraint is
tolerable: people comment, and the agent actions it here.

Where you will not or cannot do what was asked, say so on the task, with the
reason. An unanswered comment is the one failure mode this whole loop exists to
prevent.

### 3. What a person told you to close or reopen

`move_task` refuses to move a task to `done`, or out of `done` or `cancelled`,
without an `instruction` naming who asked and what they said. Normally a
privileged person approves work in `in_review` and reopens from the board, and
you should not be doing it at all.

If somebody in this session has told you to, pass their instruction verbatim —
it is recorded as a comment on the task. Never write one yourself, never infer
one from a comment that only implies it, and never move your own work to `done`
because you believe it is finished. Finished work goes to `in_review` with a
comment saying what to check.

### 4. Stale and blocked work

From `board_summary`:

- **Stale** — `in_progress`, `in_review` or `blocked` and untouched for a
  fortnight. Staleness is measured from the last change to the task, which a
  comment deliberately does not touch, so a task people are still discussing and
  nobody has acted on shows up here. Ask about each one on the task itself, and
  expect it to still be listed next time: what takes a task off this list is
  something changing on it, not somebody talking about it.
- **Blocked** — every open task either sitting in `blocked` or with a live
  `blocks` link from work that has not finished, so each entry carries its
  `status`. `blocked` with `blocked_by` empty needs the blocker linked or the
  task moved out; anything else with a live blocker is either stuck and belongs
  in `blocked`, or the link is stale and comes off.

## Then report

Tell the person, briefly:

- what people did while you were away, in a line or two;
- what you triaged, and what you promoted;
- anything you refused to do and why;
- anything you want a decision on.

## Rules that do not bend

- Every write carries `actor_type = 'agent'`, so the log reads as a two-party
  conversation. The tools do this; nothing you pass changes it.
- You own priority, assignee, labels, dates and forward movement. Humans own
  creating, commenting, and the three privileged actions — approve, request
  changes, reopen — which you never take.
- Cancelling is the one action both of you have. Anyone can cancel from the
  board, and you cancel duplicates and test tasks here without anybody's
  instruction: cancel is for work that should not happen, and waiting for a
  session to bless that helps nobody. `done` and reopening are the ones that
  need a person's instruction, and cancelling finished work is refused outright
  — reopen it first.
- A status or priority the tools refuse as unrecognised was written by a newer
  client. Report it and leave the row alone — do not work around it.
- Write `custom_fields` only when a person has explicitly asked for it.
