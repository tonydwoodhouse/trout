// The board, against a real SQL Server: the board's six human actions,
// and the triage feed the agent reads them back through.
//
// The actions themselves are C# (templates/aspnet/Trout): a person clicks, and
// the scaffolded runtime writes the rows. What is checked here is the half of
// that contract the plugin can check without a browser - that those rows produce
// the feed the agent triages from, that human writes are not held to the agent's
// rules, and that the feed stays inside one app. The other half (the buttons, who
// is offered which, the antiforgery token) is checked by opening the board in the
// host app, because that is the only place those exist.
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
const DB = `trout_board_${newId().toLowerCase()}`;
const withDb = (cs, db) => cs.replace(/(Database|Initial Catalog)\s*=\s*[^;]*/i, `Database=${db}`);

describe('the board\'s actions and the triage feed', { skip: BASE ? false : 'set TROUT_TEST_CONNECTION to run' }, () => {
  let conn;
  let acme;         // the acme repository - what the host app's C# writes through
  let board;
  let agent;      // trout-mcp on acme
  let other;      // a second app sharing the database
  let dana;       // an ordinary viewer, upserted by the host app when they opened the board
  const sessions = [];

  /** Call a tool; parse the JSON it returns, or throw its refusal. */
  const call = async (client, name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const text = res.content[0].text;
    if (res.isError) throw Object.assign(new Error(text), { refusal: true });
    return JSON.parse(text);
  };

  async function clientFor(appSlug) {
    const session = new Session({
      dialect: 'sqlserver',
      connectionString: withDb(BASE, DB),
      appSlug,
      boardSlug: 'default',
      deploymentLabel: 'test-runner',
    });
    sessions.push(session);
    const server = createServer(session);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'board-test', version: '0.0.0' });
    await Promise.all([server.connect(a), client.connect(b)]);
    return client;
  }

  /** What the board does when somebody files a task: needs_triage, reported by them. */
  const file = (title, description = null) => acme.createTask({
    boardId: board.board_id, title, description, reporterId: dana,
    actorType: 'human', actorPrincipalId: dana,
  });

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
    board = await acme.ensureBoard({ slug: 'default', name: 'Acme', keyPrefix: 'ACME' });

    const initech = new TroutRepository(conn);
    await initech.upsertApp({ slug: 'initech', name: 'Initech' });
    await initech.ensureBoard({ slug: 'default', name: 'Initech', keyPrefix: 'INI' });

    dana = newId();
    await conn.exec(
      'INSERT INTO trout_principals (principal_id, app_id, auth_scheme, external_id, display_name, '
      + "email, created_at, updated_at) VALUES (@id, @app, 'entra', @oid, 'Dana Reviewer', "
      + "'dana@example.com', @now, @now)",
      { id: dana, app: acme.appId, oid: '00000000-0000-0000-0000-00000000da7a', now: new Date() }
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

  test('filing, commenting and cancelling all reach the agent through list_changes', async () => {
    const filed = await file('Export drops the last row', 'Seen on the October file.');
    assert.equal(filed.status, 'needs_triage', 'work people file is the handoff state, not backlog');
    await acme.addComment(filed.task_key, 'Only on files over 10MB.', {
      actorType: 'human', authorPrincipalId: dana,
    });
    const junk = await file('Test task from my machine');
    await acme.moveTask(junk.task_key, { status: 'cancelled' }, { actorType: 'human', actorPrincipalId: dana });

    const feed = await call(agent, 'list_changes', { since: '2000-01-01T00:00:00Z' });
    assert.equal(feed.task_count, 2);
    const byKey = Object.fromEntries(feed.tasks.map((t) => [t.task_key, t]));

    const one = byKey[filed.task_key];
    assert.equal(one.status, 'needs_triage');
    assert.deepEqual(one.changes.map((c) => c.field), ['created', 'comment']);
    assert.ok(one.changes.every((c) => c.actor_type === 'human' && c.actor === 'Dana Reviewer'),
      'the feed names who did it, so triage reads as a conversation');
    // The body travels with the event: triage reads what people said without a
    // get_task for each one.
    assert.equal(one.changes[1].comment, 'Only on files over 10MB.');

    const two = byKey[junk.task_key];
    assert.equal(two.status, 'cancelled');
    const cancel = two.changes.find((c) => c.field === 'status');
    assert.deepEqual([cancel.old_value, cancel.new_value], ['needs_triage', 'cancelled']);
  });

  test('approving and reopening are the human moves the agent may not make alone', async () => {
    const t = await file('Rounding on invoice totals');
    await acme.moveTask(t.task_key, { status: 'in_review' }, { actorType: 'agent' });

    // The agent is refused without an instruction from a person...
    await assert.rejects(
      call(agent, 'move_task', { key: t.task_key, status: 'done' }),
      /cannot be moved to done by the agent/
    );
    // ...and a privileged person approving on the board needs none: the decision
    // is theirs, and the event says it was a person who made it.
    await acme.moveTask(t.task_key, { status: 'done' }, { actorType: 'human', actorPrincipalId: dana });
    const approved = await acme.getTaskByKey(t.task_key);
    assert.equal(approved.status, 'done');

    // Reopening clears completed_at, so reopened work does not read as finished.
    await acme.moveTask(t.task_key, { status: 'todo' }, { actorType: 'human', actorPrincipalId: dana });
    const reopened = await call(agent, 'get_task', { key: t.task_key });
    assert.equal(reopened.status, 'todo');
    assert.equal(reopened.completed_at, null);

    const feed = await call(agent, 'list_changes', { since: '2000-01-01T00:00:00Z' });
    const mine = feed.tasks.find((x) => x.task_key === t.task_key);
    assert.deepEqual(
      mine.changes.filter((c) => c.field === 'status').map((c) => c.new_value),
      ['done', 'todo'],
      'the in_review move was the agent\'s, so a human-only feed leaves it out'
    );
  });

  test('with no `since` the feed is everything since the agent last wrote', async () => {
    const before = await file('Before the agent looked');
    await call(agent, 'comment', { key: before.task_key, body: 'Picked this up.' });
    const after = await file('After the agent looked');

    const feed = await call(agent, 'list_changes', {});
    assert.equal(feed.since_defaulted, true);
    assert.deepEqual(feed.tasks.map((t) => t.task_key), [after.task_key],
      'only what happened after the agent\'s own last event');
  });

  test('a truncated feed says where to carry on from, and carrying on does not repeat', async () => {
    const start = new Date();
    const keys = [];
    for (let i = 0; i < 5; i++) keys.push((await file(`Batch ${i}`)).task_key);

    const first = await call(agent, 'list_changes', { since: start.toISOString(), limit: 2 });
    assert.equal(first.truncated, true);
    assert.equal(first.event_count, 2);

    const rest = await call(agent, 'list_changes', { cursor: first.next_cursor, limit: 100 });
    assert.equal(rest.truncated, false);
    const seen = [...first.tasks, ...rest.tasks].map((t) => t.task_key);
    assert.deepEqual(seen, keys, 'every filing exactly once, in the order they happened');

    // Nothing has happened since, so carrying on again reports nothing rather
    // than replaying the page.
    const none = await call(agent, 'list_changes', { cursor: rest.next_cursor, limit: 100 });
    assert.equal(none.event_count, 0);
    assert.equal(none.next_cursor, rest.next_cursor, 'an empty feed leaves the cursor where it was');

    await assert.rejects(
      call(agent, 'list_changes', { cursor: 'not-a-cursor|' }), /not a cursor from list_changes/
    );
  });

  test('a burst of writes inside one millisecond is not half-lost at a page boundary', async () => {
    const start = new Date();
    // Same task, same transaction-less burst: several events share a timestamp,
    // which is exactly what a time-only cursor would skip past.
    const t = await file('Burst');
    const now = new Date();
    for (let i = 0; i < 6; i++) {
      await conn.exec(
        'INSERT INTO trout_task_events (event_id, app_id, task_id, actor_principal_id, actor_type, '
        + "field, old_value, new_value, occurred_at) VALUES (@id, @app, @task, @who, 'human', "
        + "'comment', NULL, @n, @at)",
        { id: newId(), app: acme.appId, task: t.task_id, who: dana, n: String(i), at: now }
      );
    }

    const seen = [];
    let cursor = null;
    for (let page = 0; page < 10; page++) {
      const feed = await call(agent, 'list_changes',
        cursor ? { cursor, limit: 2 } : { since: start.toISOString(), limit: 2 });
      for (const task of feed.tasks) for (const c of task.changes) seen.push(c.new_value);
      cursor = feed.next_cursor;
      if (!feed.truncated) break;
    }
    assert.deepEqual(seen.filter((v) => /^[0-5]$/.test(v)).sort(), ['0', '1', '2', '3', '4', '5']);
  });

  test('the feed stops at the app boundary, like every other query', async () => {
    const mine = await call(agent, 'list_changes', { since: '2000-01-01T00:00:00Z', actor: 'any', limit: 1000 });
    assert.ok(mine.tasks.length > 0);
    assert.ok(mine.tasks.every((t) => t.task_key.startsWith('ACME-')));

    const theirs = await call(other, 'list_changes', { since: '2000-01-01T00:00:00Z', actor: 'any', limit: 1000 });
    assert.deepEqual(theirs.tasks, [], 'the other app shares the database and sees none of this');
  });

  test('a soft-deleted task drops out of the feed rather than arriving without a title', async () => {
    const gone = await file('Filed, then withdrawn');
    await conn.exec(
      'UPDATE trout_tasks SET deleted_at = @now WHERE app_id = @app AND task_key = @key',
      { now: new Date(), app: acme.appId, key: gone.task_key }
    );
    const feed = await call(agent, 'list_changes', { since: '2000-01-01T00:00:00Z', limit: 1000 });
    assert.ok(!feed.tasks.some((t) => t.task_key === gone.task_key));
  });
});
