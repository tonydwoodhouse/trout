// trout-mcp's tools. Each is a thin shell over lib/repo.mjs: the repository owns
// the SQL, the app scoping and the event log, so nothing here can write a row
// for another app or skip an event, whatever arguments the caller sends.
//
// Every write carries actor_type = 'agent', so the event log reads as a
// two-party conversation between the agent and the humans on the board.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { PLUGIN_VERSION, STATUSES, PRIORITIES, LINK_ALIASES } from '../../lib/version.mjs';
import { TroutRefusal } from '../../lib/repo.mjs';
import { ENVIRONMENT_STATUSES } from '../../lib/releases.mjs';

const INSTRUCTIONS = `Trout is the task board for this app. Tasks live in a central database shared by
every app that installs trout; these tools only ever see this app's rows.

- Refer to tasks by their key (e.g. ACME-142). Put the key in every commit message and PR title
  for work on that task: release linking matches on the literal string.
- Start a session with list_changes: people file, comment and cancel on the board while you are
  away, and there are no notifications. It defaults to everything since the last event you wrote.
- You own priority, assignee, labels, dates and forward movement. Humans create tasks, comment,
  and - if privileged - approve work in in_review and reopen done or cancelled tasks.
- Cancelling belongs to both of you: anyone can cancel from the board, and you cancel duplicates
  and test tasks at triage without needing an instruction. done and reopening are the two that
  need one.
- Never move a task to done, or reopen a done or cancelled task, of your own accord. Finished
  work goes to in_review with a comment on what to check; a privileged person approves it. Do
  either only when a person has explicitly told you to, and pass move_task their instruction
  (who asked, and what they said) - it is recorded on the task. Never invent or infer one.
- At deploy time, open a release with create_release and link every task whose key appears in the
  commits or PRs in range, then stamp each environment with set_release_environment as the deploy
  gets there. A task's deployment badge is derived from those rows and from nothing else, so a
  release nobody opened is work that shipped invisibly.
- board_summary is the grooming view: the untriaged inbox, what is blocked and on what, and what has
  stopped moving. link_tasks records why two tasks belong together - a duplicate, a blocker, a
  relation - and one link shows on both tasks, so it never has to be written twice.
- When you cannot or should not act on something, say why in a comment on the task.
- Write custom_fields only when a person has explicitly asked for it.
- A status or priority you do not recognise was written by a newer client: report it, don't change it.`;

const board = z.string().optional()
  .describe('Board slug. Defaults to the board in the trout config.');
const key = z.string().min(1)
  .describe('Task key, e.g. ACME-142 (or the 12-character task id).');
const when = z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'an ISO 8601 date or timestamp');

export function createServer(session) {
  const server = new McpServer(
    { name: 'trout', version: PLUGIN_VERSION },
    { instructions: INSTRUCTIONS }
  );

  const tool = (name, config, handler) => server.registerTool(name, config, async (args) => {
    try {
      return result(await handler(args ?? {}), session);
    } catch (err) {
      return failure(err);
    }
  });

  const readOnly = { readOnlyHint: true, openWorldHint: false };
  const writes = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

  tool('list_tasks', {
    title: 'List tasks',
    description: 'List tasks on a board, filtered by status, assignee, label or last update. '
      + 'Ordered by board position. Returns at most `limit` tasks and says when there were more.',
    inputSchema: {
      board,
      status: z.array(z.string()).optional()
        .describe(`Only these statuses. Canonical: ${STATUSES.join(', ')}.`),
      assignee: z.string().optional()
        .describe('Principal id or email, or "none" for unassigned tasks.'),
      label: z.string().optional().describe('Only tasks carrying this label.'),
      updated_since: when.optional().describe('Only tasks changed after this ISO 8601 timestamp.'),
      limit: z.number().int().min(1).max(500).optional().describe('Default 100.'),
    },
    annotations: readOnly,
  }, (a) => session.run(async (repo) => {
    let assigneeId = null;
    const unassigned = a.assignee === 'none';
    if (a.assignee && !unassigned) assigneeId = (await repo.resolvePrincipal(a.assignee)).principal_id;
    return repo.listTasks({
      boardSlug: a.board ?? session.boardSlug,
      statuses: a.status,
      assigneeId,
      unassigned,
      label: a.label,
      updatedSince: a.updated_since ? new Date(a.updated_since) : undefined,
      limit: a.limit,
    });
  }));

  tool('get_task', {
    title: 'Get a task',
    description: 'One task in full: fields, labels, links, comments in order, the event history, '
      + 'and attachment metadata. Each link carries a relation phrased from this task\'s side - '
      + 'duplicated_by, blocked_by - as well as the stored type and direction.',
    inputSchema: { key, board: z.string().optional().describe('Only needed if two boards share a key.') },
    annotations: readOnly,
  }, (a) => session.run((repo) => repo.getTask(a.key, { boardSlug: a.board })));

  tool('create_task', {
    title: 'Create a task',
    description: 'Create a task. Only the title is required. Lands in backlog unless a status is given; '
      + 'it cannot be created as done (create it, then move_task with the person\'s instruction).',
    inputSchema: {
      title: z.string().min(1).max(400),
      description: z.string().optional().describe('Markdown.'),
      board,
      status: z.enum(STATUSES.filter((s) => s !== 'done')).optional().describe('Default backlog.'),
      priority: z.enum(PRIORITIES).optional().describe('Default none.'),
      assignee: z.string().optional().describe('Principal id or email of someone who has used the board.'),
      labels: z.array(z.string().min(1).max(100)).optional()
        .describe('Label names; new names are added to the board vocabulary.'),
      due_at: when.optional(),
      custom_fields: z.record(z.string(), z.unknown()).optional()
        .describe('Per-app JSON. Only when a person explicitly asked for it.'),
    },
    annotations: writes,
  }, (a) => session.write(async (repo) => {
    const b = await repo.boardBySlug(a.board ?? session.boardSlug);
    const assigneeId = a.assignee ? (await repo.resolvePrincipal(a.assignee)).principal_id : null;
    const created = await repo.createTask({
      boardId: b.board_id,
      title: a.title,
      description: a.description ?? null,
      status: a.status ?? 'backlog',
      priority: a.priority ?? 'none',
      assigneeId,
      dueAt: a.due_at ? new Date(a.due_at) : null,
      labels: a.labels ?? [],
      customFields: a.custom_fields ?? null,
      actorType: 'agent',
    });
    return { ...created, board: b.slug };
  }));

  tool('update_task', {
    title: 'Update a task',
    description: 'Change agent-owned fields: title, description, priority, assignee, due date, labels, '
      + 'custom fields. Omitted fields are left alone; null clears. Writes one event per changed field. '
      + 'Status is not changed here - use move_task.',
    inputSchema: {
      key,
      board: z.string().optional().describe('Only needed if two boards share a key.'),
      title: z.string().min(1).max(400).optional(),
      description: z.string().nullable().optional(),
      priority: z.enum(PRIORITIES).optional(),
      assignee: z.string().nullable().optional().describe('Principal id or email; null unassigns.'),
      due_at: when.nullable().optional(),
      add_labels: z.array(z.string().min(1).max(100)).optional(),
      remove_labels: z.array(z.string().min(1)).optional(),
      custom_fields: z.record(z.string(), z.unknown()).nullable().optional()
        .describe('Replaces the whole object. Only when a person explicitly asked for it.'),
      status: z.string().optional().describe('Not accepted here: use move_task.'),
    },
    annotations: { ...writes, idempotentHint: true },
  }, (a) => session.write(async (repo) => {
    if (a.status !== undefined) {
      throw new TroutRefusal('update_task does not change status. Use move_task.');
    }
    let assigneeId;
    if (a.assignee === null) assigneeId = null;
    else if (a.assignee !== undefined) assigneeId = (await repo.resolvePrincipal(a.assignee)).principal_id;
    return repo.updateTask(a.key, {
      title: a.title,
      description: a.description,
      priority: a.priority,
      assigneeId,
      dueAt: a.due_at === undefined ? undefined : a.due_at && new Date(a.due_at),
      customFields: a.custom_fields,
      addLabels: a.add_labels,
      removeLabels: a.remove_labels,
    }, { boardSlug: a.board, actorType: 'agent' });
  }));

  tool('move_task', {
    title: 'Move a task',
    description: 'Change a task\'s status, its position in the column, or both. Position is one of '
      + 'position (top|bottom), before (a task key) or after (a task key), in the destination column. '
      + 'Moving to done, or out of done/cancelled, is refused unless `instruction` carries an explicit '
      + 'instruction from a person: normally a privileged person approves from in_review and reopens.',
    inputSchema: {
      key,
      board: z.string().optional().describe('Only needed if two boards share a key.'),
      status: z.enum(STATUSES).optional(),
      position: z.enum(['top', 'bottom']).optional(),
      before: z.string().optional().describe('Place directly above this task.'),
      after: z.string().optional().describe('Place directly below this task.'),
      instruction: z.string().optional().describe(
        'Only for moving to done or out of done/cancelled, and only when a person explicitly told you '
        + 'to: who asked and what they said, e.g. "Sam, in this session: mark ACME-14 done, shipped by '
        + 'hand". Recorded as a comment on the task. Never supply one on your own initiative.'
      ),
    },
    annotations: { ...writes, idempotentHint: true },
  }, (a) => session.write((repo) => repo.moveTask(a.key, {
    status: a.status, position: a.position, before: a.before, after: a.after,
    instruction: a.instruction,
  }, { boardSlug: a.board, actorType: 'agent' })));

  tool('list_changes', {
    title: 'List changes',
    description: 'The triage feed: what happened on this app\'s tasks since a timestamp, oldest first, '
      + 'grouped by task. Comment events carry the comment body, so there is no need to get_task each one. '
      + 'With no `since` it starts at the last event you wrote, which is what happened while you were away. '
      + 'Run it at the start of a session, before anything else.',
    inputSchema: {
      board,
      since: when.optional()
        .describe('ISO 8601 timestamp, inclusive. Default: the last event you wrote.'),
      cursor: z.string().optional()
        .describe('The `next_cursor` from a truncated result, to carry on exactly where it stopped. '
          + 'Use this rather than `since` to page: timestamps are stored to the millisecond and a '
          + 'burst of writes shares one.'),
      actor: z.enum(['human', 'agent', 'system', 'any']).optional()
        .describe('Whose changes. Default human - what people did while you were away.'),
      limit: z.number().int().min(1).max(1000).optional().describe('Default 200.'),
    },
    annotations: readOnly,
  }, (a) => session.run((repo) => repo.listChanges({
    since: a.since ? new Date(a.since) : null,
    cursor: a.cursor,
    boardSlug: a.board,
    actorType: a.actor ?? 'human',
    limit: a.limit,
  })));

  tool('comment', {
    title: 'Comment on a task',
    description: 'Add a comment as the agent. Use it to explain a decision, ask a question, or say why '
      + 'something a person asked for was not done.',
    inputSchema: {
      key,
      board: z.string().optional().describe('Only needed if two boards share a key.'),
      body: z.string().min(1).describe('Markdown.'),
      parent_comment_id: z.string().optional().describe('Reply to this comment.'),
    },
    annotations: writes,
  }, (a) => session.write((repo) => repo.addComment(a.key, a.body, {
    boardSlug: a.board, parentCommentId: a.parent_comment_id, actorType: 'agent',
  })));

  tool('link_tasks', {
    title: 'Link two tasks',
    description: 'Record a typed relationship between two tasks: blocks, duplicates or relates_to. '
      + 'The link is one row read from both ends, so it shows on both tasks straight away - name the '
      + 'inverse (blocked_by, duplicated_by) and the pair is swapped rather than a second link written. '
      + 'Pass remove: true to take one off. Both tasks get an event, each phrased from its own side.',
    inputSchema: {
      from: key,
      to: z.string().min(1).describe('The other task, by key or id.'),
      link_type: z.enum(Object.keys(LINK_ALIASES))
        .describe('Read as "<from> <link_type> <to>": ACME-8 duplicates ACME-3 means ACME-8 is the copy.'),
      board: z.string().optional().describe('Only needed if two boards share a key.'),
      remove: z.boolean().optional().describe('Remove this link instead of adding it.'),
    },
    annotations: { ...writes, idempotentHint: true },
  }, (a) => session.write((repo) => repo.linkTasks(a.from, a.to, a.link_type, {
    boardSlug: a.board, remove: a.remove ?? false, actorType: 'agent',
  })));

  tool('board_summary', {
    title: 'Summarise a board',
    description: 'The board at a glance, for grooming: counts by status, the untriaged inbox oldest '
      + 'first, what is blocked and on what, and what has stopped moving. Blocked is wider than the '
      + 'column - every open task either sitting in blocked or with a live blocks link from work that '
      + 'has not finished - so each entry carries its status. Staleness is measured from '
      + 'the last change to the task, which a comment does not touch - so a task people are still '
      + 'talking about and nobody has acted on is one of the ones it lists, and stays on the list '
      + 'until something about the task changes.',
    inputSchema: {
      board,
      stale_days: z.number().int().min(1).max(365).optional()
        .describe('How long in_progress, in_review or blocked work may sit untouched. Default 14.'),
      limit: z.number().int().min(1).max(200).optional()
        .describe('Longest list in each section. Default 20; the result says when one was cut short.'),
    },
    annotations: readOnly,
  }, (a) => session.run((repo) => repo.boardSummary({
    boardSlug: a.board ?? session.boardSlug,
    staleDays: a.stale_days,
    limit: a.limit,
  })));

  // ------------------------------------------------------------- releases --
  // A release is a batch of tasks, not a task: modelling deployment as extra
  // statuses fails because a task is in staging *and* not in production at once.
  // The agent writes these at deploy time, because it is what knows what shipped.

  tool('create_release', {
    title: 'Create a release',
    description: 'Open a release - the batch of tasks one deployment carries - and link the tasks in '
      + 'it. Pass task keys, or `commits` (the commit messages and PR titles in the range that is '
      + 'shipping) to link every task whose key appears in them; linking matches on the literal key, '
      + 'so a commit without one is invisible here and its task never gets a deployment badge. Then '
      + 'stamp progress with set_release_environment: a task\'s deployment state is derived from '
      + 'these rows at read time and stored nowhere, so there is nothing to keep in sync afterwards.',
    inputSchema: {
      label: z.string().min(1).max(100).describe('What this deployment is called, e.g. 2026.9.3.'),
      notes: z.string().optional().describe('What shipped, in prose.'),
      tasks: z.array(z.string().min(1)).optional().describe('Task keys (ACME-142) or 12-character ids.'),
      commits: z.string().optional()
        .describe('Commit messages and PR titles to scan for this app\'s task keys. Paste the range as-is.'),
      extend: z.boolean().optional()
        .describe('Add to the release with this label if it already exists, instead of refusing. '
          + 'For work that joins a release after it was opened, and before it has been deployed '
          + 'anywhere: once it has landed, adding to it is refused, because the new work would wear '
          + 'the badge of a build it was not in. Open a new release for that.'),
    },
    annotations: writes,
  }, (a) => session.write((repo) => repo.createRelease({
    label: a.label,
    notes: a.notes ?? null,
    tasks: a.tasks ?? [],
    commits: a.commits ?? null,
    extend: a.extend ?? false,
    actorType: 'agent',
  })));

  tool('set_release_environment', {
    title: 'Set a release environment',
    description: 'Record how far a release has got: one environment and its status. The badge on a '
      + 'task card is the furthest environment any release containing it has reached, so this is what '
      + 'puts it there. Environments are ranked by the pipeline in this project\'s trout config '
      + `(${session.pipeline.join(' -> ')}); one the pipeline does not name ranks below all of them `
      + 'unless you pass a rank.',
    inputSchema: {
      release: z.string().min(1).describe('The release label (2026.9.3) or its id.'),
      environment: z.string().min(1).max(32).describe('staging, production, ...'),
      status: z.enum(ENVIRONMENT_STATUSES).optional()
        .describe('Default deployed. Only deployed counts towards the badge.'),
      deployed_at: when.optional().describe('When it landed. Defaults to now for a deployed status.'),
      rank: z.number().int().min(0).max(1000).optional()
        .describe('How far along the pipeline this environment is, when the config does not name it.'),
    },
    annotations: { ...writes, idempotentHint: true },
  }, (a) => session.write((repo) => repo.setReleaseEnvironment(a.release, {
    environment: a.environment,
    status: a.status,
    deployedAt: a.deployed_at ? new Date(a.deployed_at) : null,
    rank: a.rank ?? null,
    pipeline: session.pipeline,
  }, { actorType: 'agent' })));

  tool('list_releases', {
    title: 'List releases',
    description: 'Releases in this app, newest first, each with the environments it has reached and '
      + 'the tasks in it. Pass `release` for one by label or id.',
    inputSchema: {
      release: z.string().optional().describe('One release, by label or id.'),
      limit: z.number().int().min(1).max(200).optional().describe('Default 20.'),
    },
    annotations: readOnly,
  }, (a) => session.run((repo) => repo.listReleases({ ref: a.release ?? null, limit: a.limit })));

  return server;
}

function result(value, session) {
  const payload = session.skew?.level === 'warn' ? { warning: session.skew.message, ...value } : value;
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
}

function failure(err) {
  const text = err instanceof TroutRefusal ? err.message : `trout error: ${err.message}`;
  return { content: [{ type: 'text', text }], isError: true };
}
