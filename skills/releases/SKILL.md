---
name: releases
description: "Open a trout release from a commit range at deploy time and stamp each environment as the deploy reaches it, so every shipped task gets its deployment badge. Use when deploying or releasing, when asked what shipped or what is in production, when cutting a release, or after a rollback."
---

# The release workflow

A release is a batch of tasks, not a task. Status is one value and deployment is
not — a task is in staging *and* not in production at the same time — so
environment lives on the release and nowhere else, and a task's deployment badge
is **derived** from those rows at read time. Nothing is written onto the task, so
the badge on a card cannot drift out of step with what actually shipped.

Which means: if nobody opens a release, the work shipped invisibly. Stakeholders
open the board to find out whether something is in production, and a task with
no badge tells them it is not.

The agent does this, at deploy time, because the agent is what knows what
shipped.

## 1. Get the commit range

Whatever is going out, as text — commit messages, PR titles, or both:

```bash
git log --oneline <last released tag or sha>..HEAD
```

You do not need to parse it. Pass the whole thing to `create_release` as
`commits` and it scans for this app's board prefixes. Scoping to this app's
prefixes is deliberate: another system's `JIRA-9` in a merge message is not
mistaken for one of ours, and `ACME-0142` is read as `ACME-142`, since keys are
issued without leading zeros.

## 2. Open the release

`create_release` with a `label` — what the deployment is called, `2026.9.3` or a
tag or a build number — and the `commits`. Add `notes` if there is anything to
say in prose.

Read what comes back. It tells you exactly what was linked and what was not:

- **`linked`** — the tasks that will carry the badge.
- **a key with no task behind it** — reported, not thrown. A range routinely
  mentions a branch nobody filed, or a task since removed. One stale key must not
  cost the whole release. Mention it to the person; it is usually a typo in a
  commit message.
- **a key that matches a task on two boards** — reported apart from the ones that
  match nothing, because that one is answerable: pass the id.
- **no keys in the range at all** — refused. That is the case the whole scheme
  exists to catch: work that is shipping invisibly. Do not work around it by
  passing task keys by hand until you know why. Either the range is wrong, or
  people have been committing without keys, and the second one is worth saying
  out loud.

### Labels

A label already in use is refused. Two releases under one label are two batches
reported as one. If work genuinely joined a release after it was opened, pass
`extend: true` — re-linking a task that is already in it is a no-op.

`extend` is itself refused once the release has been deployed anywhere. Work
added afterwards would wear the badge of a build it was never in, which is the
one way a derived badge can still lie. Open a new release.

## 3. Stamp each environment as the deploy reaches it

`set_release_environment` with the release label, the `environment`, and its
`status`. Only `deployed` counts towards the badge: `pending`, `deploying`,
`failed` and `rolled_back` are history, not a place the work is.

Do this as the deploy progresses, not all at the end. Each arrival writes an
event on **every** task in the release, so a task's own history says where the
work got to and the next `list_changes` shows the deploy.

Environments are ranked by this project's `environments` config, which is what
decides "furthest". An environment the pipeline does not name ranks below all of
them, so an ad-hoc `hotfix-box` never outranks production; pass `rank` if it
should.

## 4. A rollback

Set the environment to `rolled_back`. The badge drops with it, and the removal
is written as an event on every task in the release — because a history of
arrivals alone would leave the badge dropping unexplained.

When you redeploy afterwards, stamp `deployed` again. The date becomes the
deploy that actually landed, not the one that was undone: keeping the old date
would have the badge claim the work had been in production since before it was
taken out of it. Re-stamping a row that is still deployed keeps its date — the
same deploy said twice is not a new one.

## Keys in the history are the whole mechanism

Release linking matches on the literal task key, so a commit without one is
invisible here and its task never gets a badge. That is why keys are mandatory
in commit messages and PR titles.

When you commit work for a task, put its key in the message. When you open a PR,
put it in the title. If you are asked to fix the badge on a task whose commits
have no key, the answer is not to link it by hand and move on — say that the
commits are missing the key, link it by hand this once, and the next range will
be right.

## Reading it back

`list_releases` gives the releases newest first, the environments each has
reached, and the tasks in each. `/trout:status` prints the last five, which is
where "we deployed and nobody opened a release" shows up.
