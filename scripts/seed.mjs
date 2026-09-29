#!/usr/bin/env node
// A demo board with two dozen tasks across every status, so the UI can be judged
// against something realistic rather than against three cards.
//
//   node scripts/seed.mjs --connection "<cs>" [--app-slug demo] [--reset]
//
// It refuses to run against an app whose board already has tasks unless --reset is
// given, and --reset cancels rather than deletes: nothing here ever DELETEs.

import { argv, exit } from 'node:process';
import { getDialect } from '../lib/dialects/index.mjs';
import { loadConfig } from '../lib/config.mjs';
import { TroutRepository } from '../lib/repo.mjs';
import { newId } from '../lib/ids.mjs';
import { pipelineFor } from '../lib/releases.mjs';

const args = Object.fromEntries(
  argv.slice(2).flatMap((a, i, all) => (a.startsWith('--')
    ? [[a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]]
    : []))
);

const TASKS = [
  ['Board page renders empty state with the constraint explained', 'todo', 'medium'],
  ['Task keys rejected in PR titles by a CI check', 'todo', 'high'],
  ['Attachment size cap returns a readable message, not a 500', 'backlog', 'low'],
  ['Release badge shows furthest environment reached', 'in_progress', 'high'],
  ['Triage skill reads list_changes since last agent event', 'in_progress', 'urgent'],
  ['Principal upsert survives a display-name change', 'done', 'medium'],
  ['sp_getapplock released when the runner throws mid-migration', 'done', 'high'],
  ['Unknown status renders as a raw string in the column header', 'done', 'medium'],
  ['Stale in_progress items flagged after 5 days', 'needs_triage', 'none'],
  ['Comment threading depth limited to one reply level', 'needs_triage', 'none'],
  ['Board polling interval configurable per app', 'needs_triage', 'none'],
  ['Postgres dialect: pg_advisory_lock', 'backlog', 'low'],
  ['Cross-app reporting view over app_id', 'backlog', 'low'],
  ['Epics: parent_id surfaced in the detail view', 'backlog', 'none'],
  ['Approve refused for a non-privileged user, with the reason shown', 'in_review', 'high'],
  ['Reopen writes an event with actor_type human', 'in_review', 'medium'],
  ['Download sets Content-Disposition and nosniff', 'in_review', 'medium'],
  ['Legacy auth scheme resolver for Acme', 'blocked', 'high'],
  ['Trout.Approver role assigned in the tenant', 'blocked', 'urgent'],
  ['Key Vault connection string provider', 'blocked', 'low'],
  ['Drag-and-drop on the board', 'cancelled', 'none'],
  ['SQLite dialect for local development', 'cancelled', 'none'],
  ['Per-app custom workflow states', 'cancelled', 'none'],
  ['Test task filed from a dev machine', 'cancelled', 'none'],
  ['Stale items should be flagged sooner than five days', 'cancelled', 'none'],
];

// Typed relationships, keyed by title for the same reason the comments are. A
// board with no links cannot show what `blocked` is waiting on, which is the
// half of the blocked column that makes it mean anything - and the three cases
// grooming looks for are all here deliberately:
//
//   * a real chain: work in review waiting on a tenant change nobody has made;
//   * a blocker that is already done, so the task should come out of blocked;
//   * a duplicate, linked and then cancelled rather than merged away.
//
// `Key Vault connection string provider` is left blocked by nothing on purpose:
// that is the case grooming is meant to notice.
const LINKS = [
  ['Trout.Approver role assigned in the tenant', 'blocks', 'Approve refused for a non-privileged user, with the reason shown'],
  ['Principal upsert survives a display-name change', 'blocks', 'Legacy auth scheme resolver for Acme'],
  ['Epics: parent_id surfaced in the detail view', 'relates_to', 'Cross-app reporting view over app_id'],
  ['Stale items should be flagged sooner than five days', 'duplicates', 'Stale in_progress items flagged after 5 days'],
];

// Enough conversation to judge the task page against: agent and human comments
// are meant to read as two parties, and a board with none of them proves nothing.
// Keyed by the title above, so reordering TASKS cannot misattach them.
const TALK = {
  'Release badge shows furthest environment reached': [
    ['human', 'Does this need to survive a rollback, or is furthest-reached good enough?'],
    ['agent', 'Furthest reached, deliberately: the badge is derived from the release rows, so there is nothing to keep in sync. A rollback shows as a rolled_back environment rather than by moving the badge back.'],
  ],
  'Approve refused for a non-privileged user, with the reason shown': [
    ['agent', 'Ready for review. The refusal now names the app role and the allowlist rather than failing silently.'],
    ['human', 'Checked on staging with an unprivileged account. Approving this.'],
  ],
  'Trout.Approver role assigned in the tenant': [
    ['human', 'Blocked on me - I need to raise a ticket with whoever owns the tenant.'],
  ],
  'Test task filed from a dev machine': [
    ['agent', 'Cancelled at triage: filed from a developer machine against the shared database, which is the accepted cost of having one.'],
  ],
  'Stale in_progress items flagged after 5 days': [
    ['human', 'Five days feels short over a holiday. Can it be configurable?'],
  ],
  'Stale items should be flagged sooner than five days': [
    ['agent', 'The same request as the one already in the inbox - linked as a duplicate and cancelled here, so the conversation stays in one place.'],
  ],
  'Legacy auth scheme resolver for Acme': [
    ['agent', 'Blocked on the principal upsert, which has since been finished - worth unblocking at the next grooming pass.'],
  ],
  'Key Vault connection string provider': [
    ['human', 'Parked. I cannot remember what this was waiting for.'],
  ],
};

const config = await loadConfig({ required: false });
const connectionString = args.connection || config.connectionString;
if (!connectionString) {
  console.error('No connection string. Pass --connection or run /trout:init first.');
  exit(2);
}

const dialect = getDialect(args.dialect || config.dialect || 'sqlserver');
const conn = await dialect.connect(connectionString);
try {
  const repo = new TroutRepository(conn);
  const slug = args['app-slug'] || config.appSlug || 'demo';
  // Seeding a registered app must not rename it: the name is shown on its board.
  const existing = await repo.findApp(slug);
  const app = await repo.upsertApp({ slug, name: args['app-name'] || existing?.name || `${slug} (demo)` });
  const board = await repo.ensureBoard({
    slug: args['board-slug'] || config.boardSlug || 'default',
    name: 'Demo board',
    keyPrefix: args['key-prefix'] || config.keyPrefix || 'DEMO',
  });

  const counts = await repo.boardCounts();
  const populated = counts.filter((c) => c.status).reduce((n, c) => n + Number(c.n), 0);
  if (populated > 0 && !args.reset) {
    console.error(`${slug}/${board.slug} already has ${populated} task(s). Pass --reset to add a fresh set anyway.`);
    exit(3);
  }

  // The host app upserts people as they open the board. There is no host app
  // here, so the demo's one person goes in directly.
  const external = `demo-${board.board_id}`;
  const already = await conn.queryOne(
    'SELECT principal_id FROM trout_principals WHERE app_id = @appId AND auth_scheme = @scheme AND external_id = @ext',
    { appId: app.app_id, scheme: 'entra', ext: external }
  );
  let person = already?.principal_id;
  if (!person) {
    person = newId();
    await conn.exec(
      'INSERT INTO trout_principals (principal_id, app_id, auth_scheme, external_id, display_name, '
      + 'email, created_at, updated_at, last_seen_at) '
      + 'VALUES (@id, @appId, @scheme, @ext, @name, @email, @now, @now, @now)',
      {
        id: person, appId: app.app_id, scheme: 'entra', ext: external,
        name: 'Dana Reviewer', email: 'dana@example.com', now: new Date(),
      }
    );
  }

  let n = 0;
  let said = 0;
  const shipped = {};   // task keys by status, so the demo releases have something to carry
  const keys = {};      // task key by title, so LINKS can name tasks the way TALK does
  const now = Date.now();
  for (const [title, status, priority] of TASKS) {
    // Two days apart, so the oldest is about seven weeks back. Nothing here moves
    // a task after it is created, so created_at is also updated_at - and a board
    // where the oldest task is a week old has an empty stale list at the
    // fortnight default, which is the one section that would then prove nothing.
    const created = new Date(now - (TASKS.length - n) * 2 * 864e5);
    // Work people file is reported by them and lands in needs_triage; work the
    // agent files has already been triaged.
    const filed = status === 'needs_triage' || status === 'cancelled';
    const task = await repo.createTask({
      boardId: board.board_id, title, status, priority, createdAt: created, sortOrder: n * 1000,
      reporterId: filed ? person : null,
      // Work in flight has somebody's name on it, so the unassigned count in
      // board_summary means something rather than reading 100% of everything.
      assigneeId: ['in_progress', 'in_review'].includes(status) ? person : null,
      actorType: filed ? 'human' : 'agent',
      actorPrincipalId: filed ? person : null,
    });
    for (const [who, body] of TALK[title] ?? []) {
      await repo.addComment(task.task_key, body, {
        actorType: who,
        authorPrincipalId: who === 'human' ? person : null,
      });
      said += 1;
    }
    n += 1;
    keys[title] = task.task_key;
    (shipped[status] ??= []).push(task.task_key);
    console.log(`  ${task.task_key.padEnd(10)} ${status.padEnd(13)} ${title}`);
  }

  // One row per link, read from both ends: the blocker's page says "Blocks",
  // the blocked task's says "Blocked by", and nothing had to be written twice.
  for (const [from, type, to] of LINKS) {
    if (!keys[from] || !keys[to]) continue;
    await repo.linkTasks(keys[from], keys[to], type);
    console.log(`  ${keys[from].padEnd(10)} ${type.padEnd(13)} ${keys[to]}`);
  }

  // Two releases, so the derived badge can be judged as well: finished work that
  // reached production, and work in review that is only as far as staging. The
  // badge is worked out from these rows at read time and stored nowhere, which is
  // why it cannot drift - there is nothing on the task to keep in sync.
  const releases = [
    ['2026.9.1', shipped.done ?? [], [['staging', 12], ['production', 9]]],
    ['2026.9.2', shipped.in_review ?? [], [['staging', 2]]],
  ];
  for (const [label, tasks, environments] of releases) {
    if (tasks.length === 0) continue;
    await repo.createRelease({ label, tasks, extend: true, notes: 'Seeded demo release.' });
    for (const [environment, daysAgo] of environments) {
      await repo.setReleaseEnvironment(label, {
        environment,
        deployedAt: new Date(now - daysAgo * 864e5),
        pipeline: pipelineFor(config),
      });
    }
    console.log(`  ${label.padEnd(10)} released      ${tasks.join(', ')} -> ${environments.map(([e]) => e).join(', ')}`);
  }

  console.log(`\nSeeded ${n} tasks, ${said} comments and ${LINKS.length} links into ${app.slug}/${board.slug}.`);
} finally {
  await conn.close();
}
