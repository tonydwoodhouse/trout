// trout-mcp's task tools, against a real SQL Server and through a real MCP client:
//
//   * Claude Code creates, moves and comments on a task end to end
//   * every write has a matching event row
//
// plus the rules the agent is held to: app scoping in the repository, no moving
// its own work to done, no reopening, unknown values left alone, writes refused
// below min_client_version.
//
// Skipped unless TROUT_TEST_CONNECTION points at a SQL Server. Creates its own
// database and drops it afterwards.

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import * as sqlserver from '../lib/dialects/sqlserver.mjs';
import { bootstrap, applyPending, LOCK_NAME } from '../lib/migrate.mjs';
import { TroutRepository } from '../lib/repo.mjs';
import { newId } from '../lib/ids.mjs';
import { createServer } from '../mcp/src/server.mjs';
import { Session } from '../mcp/src/session.mjs';

const BASE = process.env.TROUT_TEST_CONNECTION;
const DB = `trout_test_${newId().toLowerCase()}`;
const withDb = (cs, db) => cs.replace(/(Database|Initial Catalog)\s*=\s*[^;]*/i, `Database=${db}`);

describe('trout-mcp against a real SQL Server', { skip: BASE ? false : 'set TROUT_TEST_CONNECTION to run' }, () => {
  let conn;
  let acme;          // repository scoped to the acme app, for looking behind the tools
  let agent;       // MCP client on acme
  let other;       // MCP client on a second app sharing the database
  const sessions = [];

  const configFor = (appSlug) => ({
    dialect: 'sqlserver',
    connectionString: withDb(BASE, DB),
    appSlug,
    boardSlug: 'default',
    deploymentLabel: 'test-runner',
  });

  async function clientFor(appSlug) {
    const session = new Session(configFor(appSlug));
    sessions.push(session);
    const server = createServer(session);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'mcp-test', version: '0.0.0' });
    await Promise.all([server.connect(a), client.connect(b)]);
    return client;
  }

  /** Call a tool; parse the JSON it returns, or throw its refusal. */
  const call = async (client, name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const text = res.content[0].text;
    if (res.isError) {
      const err = new Error(text);
      err.refusal = true;
      throw err;
    }
    return JSON.parse(text);
  };

  const events = async (key) => {
    const t = await acme.getTaskByKey(key);
    return acme.listEvents(t.task_id);
  };

  before(async () => {
    const admin = await sqlserver.connect(withDb(BASE, 'master'));
    await admin.batch(`CREATE DATABASE [${DB}]`);
    await admin.close();

    conn = await sqlserver.connect(withDb(BASE, DB));
    await conn.acquireLock(LOCK_NAME);
    await bootstrap(conn, 'sqlserver');
    await applyPending(conn, 'sqlserver');
    await conn.releaseLock(LOCK_NAME);

    acme = new TroutRepository(conn);
    await acme.upsertApp({ slug: 'acme', name: 'Acme' });
    await acme.ensureBoard({ slug: 'default', name: 'Acme', keyPrefix: 'ACME' });

    const initech = new TroutRepository(conn);
    await initech.upsertApp({ slug: 'initech', name: 'Initech' });
    await initech.ensureBoard({ slug: 'default', name: 'Initech', keyPrefix: 'INI' });

    // Principals are upserted by the host app as people sign in; stand one in.
    await conn.exec(
      'INSERT INTO trout_principals (principal_id, app_id, auth_scheme, external_id, display_name, '
      + 'email, created_at, updated_at) VALUES (@id, @app, \'entra\', @oid, \'Dana Reviewer\', '
      + '\'dana@example.com\', @now, @now)',
      { id: newId(), app: acme.appId, oid: '00000000-0000-0000-0000-00000000da7a', now: new Date() }
    );

    agent = await clientFor('acme');
    other = await clientFor('initech');
  });

  after(async () => {
    for (const c of [agent, other]) await c?.close().catch(() => {});
    for (const s of sessions) await s.close().catch(() => {});
    if (conn) await conn.close();
    const admin = await sqlserver.connect(withDb(BASE, 'master'));
    await admin.batch(`ALTER DATABASE [${DB}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${DB}];`);
    await admin.close();
  });

  test('the agent creates, moves and comments on a task end to end', async () => {
    const created = await call(agent, 'create_task', {
      title: 'CSV import drops the last row',
      description: 'Seen on the October file.',
      priority: 'high',
    });
    assert.equal(created.task_key, 'ACME-1');
    assert.equal(created.status, 'backlog');

    const moved = await call(agent, 'move_task', { key: 'ACME-1', status: 'in_progress' });
    assert.equal(moved.status, 'in_progress');

    const commented = await call(agent, 'comment', { key: 'ACME-1', body: 'Off-by-one in the chunker.' });
    assert.ok(commented.comment_id);

    const task = await call(agent, 'get_task', { key: 'ACME-1' });
    assert.equal(task.status, 'in_progress');
    assert.equal(task.priority, 'high');
    assert.ok(task.started_at, 'entering in_progress stamps started_at');
    assert.equal(task.comments.length, 1);
    assert.equal(task.comments[0].actor_type, 'agent');
    assert.equal(task.comments[0].body, 'Off-by-one in the chunker.');

    // Every write has its event, all as the agent. (Sorted: events in the same
    // millisecond share occurred_at, and ids are random, so ties have no order.)
    const byField = Object.fromEntries(task.events.map((e) => [e.field, e]));
    assert.deepEqual(task.events.map((e) => e.field).sort(), ['comment', 'created', 'status']);
    assert.ok(task.events.every((e) => e.actor_type === 'agent'));
    assert.deepEqual([byField.status.old_value, byField.status.new_value], ['backlog', 'in_progress']);
    assert.equal(byField.comment.new_value, commented.comment_id);
  });

  test('every write to a task writes one event per changed field, and a no-op writes none', async () => {
    await call(agent, 'create_task', { title: 'Tidy the export page' });                 // ACME-2
    const upd = await call(agent, 'update_task', {
      key: 'ACME-2', priority: 'low', description: 'Buttons misaligned', due_at: '2026-10-31',
    });
    assert.deepEqual(upd.changed.sort(), ['description', 'due_at', 'priority']);

    const noop = await call(agent, 'update_task', { key: 'ACME-2', priority: 'low' });
    assert.deepEqual(noop.changed, []);
    const noMove = await call(agent, 'move_task', { key: 'ACME-2', status: 'backlog' });
    assert.deepEqual(noMove.changed, []);

    const ev = await events('ACME-2');
    assert.deepEqual(ev.map((e) => e.field).sort(), ['created', 'description', 'due_at', 'priority']);

    // Look behind the tools: every task row that changed after creation has events
    // at or after its last update, so no write slipped past the log.
    const orphans = await conn.query(
      'SELECT t.task_key FROM trout_tasks t WHERE t.app_id = @app AND NOT EXISTS ('
      + '  SELECT 1 FROM trout_task_events e WHERE e.task_id = t.task_id AND e.occurred_at >= t.updated_at)',
      { app: acme.appId }
    );
    assert.deepEqual(orphans, [], `tasks written without a matching event: ${orphans.map((o) => o.task_key)}`);
  });

  test('labels are added, removed and re-added without a DELETE, and filter the list', async () => {
    await call(agent, 'create_task', { title: 'Invoice rounding', labels: ['billing', 'bug'] });  // ACME-3
    let list = await call(agent, 'list_tasks', { label: 'billing' });
    assert.deepEqual(list.tasks.map((t) => t.task_key), ['ACME-3']);
    assert.deepEqual(list.tasks[0].labels, ['billing', 'bug']);

    let upd = await call(agent, 'update_task', { key: 'ACME-3', remove_labels: ['billing'], add_labels: ['BUG', 'ux'] });
    assert.deepEqual(upd.changed, ['label', 'label'], 'BUG is already there, case-insensitively');
    list = await call(agent, 'list_tasks', { label: 'billing' });
    assert.equal(list.tasks.length, 0);

    upd = await call(agent, 'update_task', { key: 'ACME-3', add_labels: ['billing'] });
    assert.deepEqual(upd.changed, ['label']);
    const task = await call(agent, 'get_task', { key: 'ACME-3' });
    assert.deepEqual(task.labels, ['billing', 'bug', 'ux']);

    const labelEvents = task.events.filter((e) => e.field === 'label')
      .map((e) => `${e.old_value ?? ''}->${e.new_value ?? ''}`);
    assert.deepEqual(labelEvents.sort(), ['->billing', '->billing', '->bug', '->ux', 'billing->']);
  });

  test('assignment resolves a person by email and filters the list', async () => {
    await call(agent, 'update_task', { key: 'ACME-2', assignee: 'DANA@example.com' });
    let list = await call(agent, 'list_tasks', { assignee: 'dana@example.com' });
    assert.deepEqual(list.tasks.map((t) => t.task_key), ['ACME-2']);
    assert.equal(list.tasks[0].assignee_name, 'Dana Reviewer');

    await assert.rejects(call(agent, 'update_task', { key: 'ACME-2', assignee: 'nobody@example.com' }),
      /People appear here once they have signed in/);

    await call(agent, 'update_task', { key: 'ACME-2', assignee: null });
    list = await call(agent, 'list_tasks', { assignee: 'dana@example.com' });
    assert.equal(list.tasks.length, 0);
  });

  test('move_task places a task between its neighbours with one update', async () => {
    const a = await call(agent, 'create_task', { title: 'A', status: 'todo' });
    const b = await call(agent, 'create_task', { title: 'B', status: 'todo' });
    const c = await call(agent, 'create_task', { title: 'C', status: 'todo' });
    const order = async () => (await call(agent, 'list_tasks', { status: ['todo'] })).tasks.map((t) => t.title);
    assert.deepEqual(await order(), ['A', 'B', 'C']);

    await call(agent, 'move_task', { key: c.task_key, before: b.task_key });
    assert.deepEqual(await order(), ['A', 'C', 'B']);
    await call(agent, 'move_task', { key: a.task_key, position: 'bottom' });
    assert.deepEqual(await order(), ['C', 'B', 'A']);

    // Status and position together: land in in_progress directly above ACME-1.
    const moved = await call(agent, 'move_task', { key: b.task_key, status: 'in_progress', before: 'ACME-1' });
    const inProgress = (await call(agent, 'list_tasks', { status: ['in_progress'] })).tasks.map((t) => t.task_key);
    assert.deepEqual(inProgress, [b.task_key, 'ACME-1']);
    assert.deepEqual(moved.changed, ['status', 'sort_order']);

    await assert.rejects(call(agent, 'move_task', { key: a.task_key, before: 'ACME-1' }),
      /only be placed next to one in the column it lands in/);
  });

  test('the agent does not close or reopen work of its own accord, only on an instruction', async () => {
    await call(agent, 'move_task', { key: 'ACME-1', status: 'in_review' });
    await assert.rejects(call(agent, 'move_task', { key: 'ACME-1', status: 'done' }), /of its own accord/);
    await assert.rejects(call(agent, 'move_task', { key: 'ACME-1', status: 'done', instruction: '  ' }),
      /of its own accord/, 'a blank instruction is no instruction');
    assert.equal((await call(agent, 'get_task', { key: 'ACME-1' })).status, 'in_review');

    // Cancelling needs no instruction (test tasks get cancelled at triage)...
    const cancelled = await call(agent, 'move_task', { key: 'ACME-2', status: 'cancelled' });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.instruction_comment_id, undefined);
    assert.ok((await call(agent, 'get_task', { key: 'ACME-2' })).completed_at);
    // ...reopening does.
    await assert.rejects(call(agent, 'move_task', { key: 'ACME-2', status: 'todo' }), /Reopening/);
    const reopened = await call(agent, 'move_task', {
      key: 'ACME-2', status: 'todo', instruction: 'Sam, in this session: "reopen ACME-2, cancelled by mistake"',
    });
    assert.equal(reopened.status, 'todo');
    assert.equal((await call(agent, 'get_task', { key: 'ACME-2' })).completed_at, null,
      'reopening clears completed_at');

    // With an instruction the move lands, and the instruction is on the task for everyone to see.
    const done = await call(agent, 'move_task', {
      key: 'ACME-1', status: 'done', instruction: 'Sam, in this session: "mark ACME-1 done, verified in prod"',
    });
    assert.equal(done.status, 'done');
    const t1 = await call(agent, 'get_task', { key: 'ACME-1' });
    const note = t1.comments.find((c) => c.comment_id === done.instruction_comment_id);
    assert.match(note.body, /^Moved from in_review to done on instruction: Sam, in this session/);
    assert.equal(note.actor_type, 'agent');
    assert.ok(t1.events.some((e) => e.field === 'comment' && e.new_value === note.comment_id));

    // A human approving through the repository (as the board does) needs none.
    await acme.moveTask('ACME-2', { status: 'in_review' }, { actorType: 'human' });
    await acme.moveTask('ACME-2', { status: 'done' }, { actorType: 'human' });
    assert.equal((await acme.getTaskByKey('ACME-2')).status, 'done');
  });

  test('update_task refuses a status change rather than silently ignoring it', async () => {
    await assert.rejects(call(agent, 'update_task', { key: 'ACME-3', status: 'todo' }), /Use move_task/);
  });

  test('a task with a status this build does not know is read, and left alone', async () => {
    const board = await acme.findBoard('default');
    const odd = await acme.createTask({
      boardId: board.board_id, title: 'From a newer client', status: 'awaiting_deploy',
    });
    const read = await call(agent, 'get_task', { key: odd.task_key });
    assert.equal(read.status, 'awaiting_deploy');
    const list = await call(agent, 'list_tasks', { status: ['awaiting_deploy'] });
    assert.equal(list.tasks.length, 1);

    await assert.rejects(call(agent, 'update_task', { key: odd.task_key, priority: 'high' }), /left alone/);
    await assert.rejects(call(agent, 'move_task', { key: odd.task_key, status: 'todo' }), /left alone/);
    assert.equal((await events(odd.task_key)).length, 1, 'nothing was written');
  });

  test('another app sharing the database cannot see or touch these tasks', async () => {
    await assert.rejects(call(other, 'get_task', { key: 'ACME-3' }), /No task ACME-3/);
    await assert.rejects(call(other, 'comment', { key: 'ACME-3', body: 'hello' }), /No task ACME-3/);
    const mine = await call(other, 'create_task', { title: 'Initech rota export' });
    assert.equal(mine.task_key, 'INI-1');
    const theirs = await call(agent, 'list_tasks', { limit: 500 });
    assert.ok(!theirs.tasks.some((t) => t.task_key.startsWith('CR-')));
  });

  test('concurrent tool calls queue on one connection and mint unique keys', async () => {
    const created = await Promise.all(
      Array.from({ length: 10 }, (_, i) => call(agent, 'create_task', { title: `Burst ${i}` }))
    );
    const keys = created.map((c) => c.task_key);
    assert.equal(new Set(keys).size, 10, `duplicate keys: ${keys.join(', ')}`);
  });

  test('below min_client_version writes are refused and reads still work', async () => {
    await conn.exec("UPDATE trout_meta SET min_client_version = '9.0.0' WHERE singleton = 'X'");
    try {
      await assert.rejects(call(agent, 'create_task', { title: 'Should not land' }), /9\.0\.0/);
      await assert.rejects(call(agent, 'comment', { key: 'ACME-3', body: 'nor this' }), /9\.0\.0/);
      const list = await call(agent, 'list_tasks', {});
      assert.ok(list.tasks.length > 0);
    } finally {
      await conn.exec("UPDATE trout_meta SET min_client_version = '0.0.0' WHERE singleton = 'X'");
    }
    const count = await conn.queryOne("SELECT COUNT(*) AS n FROM trout_tasks WHERE title = 'Should not land'");
    assert.equal(Number(count.n), 0);
  });

  test('the server reports itself to the fleet as an agent deployment', async () => {
    const rows = await conn.query(
      "SELECT a.slug, c.deployment_label, c.client_kind FROM trout_app_clients c "
      + "JOIN trout_apps a ON a.app_id = c.app_id WHERE c.client_kind = 'agent' ORDER BY a.slug"
    );
    assert.deepEqual(rows.map((r) => `${r.slug}/${r.deployment_label}`), ['initech/test-runner', 'acme/test-runner']);
  });
});
