---
name: grooming
description: "Groom a trout backlog: find duplicates and link them, record blockers, chase stale work, and make sure every open task has a priority and a next step. Use when asked to groom, tidy, prune or review the backlog, to find duplicate tasks, to link related tasks, or to work out what is actually blocked."
---

# Grooming

Triage keeps the inbox empty. Grooming keeps the rest of the board honest: a
backlog where every open task has a priority, a duplicate is linked rather than
worked twice, and `blocked` means something.

Grooming is agent work — priority, labels, links and forward movement are all
agent-owned — but it is not silent work. Anything you conclude about a task goes
on the task as a comment, because the board is what the humans read.

## Start with the shape of it

`board_summary`. It answers grooming's three questions in one call:

- **the inbox** — untriaged work, oldest first. If there is any, run triage
  first; grooming a board with a full inbox is tidying around an unopened box.
- **blocked** — each task and what is blocking it, from the link rows. Wider
  than the column: it is every open task either sitting in `blocked` or with a
  live `blocks` link from work that has not finished, so each entry carries its
  `status` and the two cases want opposite actions.
- **stale** — `in_progress`, `in_review` or `blocked` and untouched for a
  fortnight. Measured from the last change to the task, which a comment does not
  touch, so a task people are still talking about and nobody has acted on is
  listed here.

It also counts the open work nobody has made a decision about: `unprioritised`,
`unassigned`, `overdue`. Those counts are the size of the job.

## Duplicates

Two tasks describing one piece of work is the expensive kind of mess: it gets
estimated twice, worked twice, and shipped once.

`list_tasks` over the open columns and read the titles. When two are the same
piece of work:

1. **Decide which one survives.** The older one usually, unless the newer one has
   the better description or the comments people have actually been using.
2. **`link_tasks`** — `from` the copy, `to` the survivor, `link_type`
   `duplicates`. It reads as a sentence: "ACME-8 duplicates ACME-3". One row, and it
   shows on both tasks straight away — the survivor gains a "Duplicated by"
   entry without anybody writing a second link.
3. **Comment on both.** On the copy: which task the work is now on. On the
   survivor: what the copy added, if anything. A person who filed the copy should
   be able to open it and find out where their report went.
4. **Cancel the copy.** Cancelling needs no instruction from anyone — that rule
   is for `done` and for reopening.

Never merge by editing one task's description into another and deleting the
first. Nothing is deleted in trout, the history is the point, and a link says
"these are the same thing" without pretending the copy never existed.

## Blockers

`blocked` is a status, and "what it is waiting on" is a link. They are two
different facts and the board needs both.

- **Blocked with nothing blocking it.** Its `status` is `blocked` and
  `blocked_by` comes back empty. Find what it is actually waiting on. If it is another task,
  `link_tasks` with `blocks` (`from` the blocker, `to` the task that is stuck).
  If it is something outside the board — a decision, a third party, a release —
  say so in a comment, because the next person to read the column will ask.
  If it is nothing, move it out of `blocked`.
- **Something blocking it, but not in `blocked`.** Its `status` is `todo`,
  `in_progress` or `in_review` and an unfinished task is linked as blocking it.
  Either the work really is stuck, in which case `move_task` it to `blocked` so
  the column says so, or the link has outlived the blocker and comes off with
  `link_tasks` and `remove`. A card claiming to be in progress behind work
  nobody has started is the one nobody notices.
- **Blocked by something that is already done.** The blocker's status comes back
  with each entry, so this is visible without a second call. Unblock the task:
  `move_task` it back to `todo` or `in_progress`, and say why in a comment.
- **A chain.** If A blocks B and B blocks C, leave both links. The chain is the
  useful thing; flattening it into "C is blocked" loses the order the work has
  to happen in.

## Relations

`relates_to` is for tasks that should be read together but neither blocks nor
duplicates the other — the same area of the code, the same customer, the same
half-finished idea. It reads the same from both ends, so linking it once from
either task is the whole job; linking it back is a no-op.

Use it sparingly. A board where everything relates to everything says nothing.

## Priority, assignee, dates

- **Every open task gets a priority.** `none` is the absence of a decision. If
  you genuinely cannot tell, ask on the task rather than guessing high.
- **Only assign people who have used the board.** Principals appear when someone
  signs in, so `update_task` can only assign someone who has been there.
- **A due date is a commitment, not a wish.** Set one where something external
  fixes it. Do not sprinkle them to create urgency.

## Stale work

For each stale task, one of three things is true, and each has an action:

- **It is still being worked on** and the board is out of date. Say so in a
  comment — but a comment does not take it off this list. Staleness is measured
  from the last change to the task, and a comment deliberately is not one. What
  clears it is recording what actually changed: `move_task` it to the column it
  is really in, or `update_task` the assignee, priority or due date. If nothing
  about the task has changed, it stays listed, which is right — a fortnight of
  "still on it" and nothing else is the thing worth noticing.
- **It has quietly stopped.** Move it back to `todo` or to `blocked` with the
  reason, so it stops claiming somebody's attention.
- **It should not happen.** Cancel it with a comment saying why.

A task sitting in `in_review` untouched for a fortnight is waiting on a person,
not on you. Comment on it naming what needs approving. It will still be on the
stale list next time, because you commenting is not the thing it is waiting for —
that is the list working, not a fault in it. Never approve it yourself: that is a
privileged human action, and the agent does not mark its own homework.

## When you are done

Report what changed: duplicates linked and cancelled, blockers recorded,
priorities set, stale work chased, and anything you want a person to decide.
Keep it to a few lines; the detail is on the tasks, which is where it is useful.
