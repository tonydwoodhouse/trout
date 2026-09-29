// Skills, links and upgrade, against a real SQL Server:
//
//   * grooming links a duplicate and the link shows on both tasks
//   * triage handles a full inbox - list_changes and board_summary between them
//     surface everything a person did while the agent was away
//   * /trout:upgrade refuses to clobber an edited file
//
// The first two go through a real MCP client, because the tools are what the
// skills use. The third runs the CLI as a process, because the exit code is part
// of the contract: a refusal has to be a failure, not a line in a list. Then -
// as in the attachments and releases suites - a throwaway web project is scaffolded, run against the
// same database behind a stub sign-in, and read over HTTP, because "the link
// shows on both tasks" is finally a claim about the page a person opens.
//
// Skipped unless TROUT_TEST_CONNECTION points at a SQL Server. Creates its own
// database and drops it afterwards. The board half also needs TROUT_TEST_DOTNET=1.

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createServer as createSocketServer } from 'node:net';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, rm as remove, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import * as sqlserver from '../lib/dialects/sqlserver.mjs';
import { bootstrap, applyPending, LOCK_NAME } from '../lib/migrate.mjs';
import { TroutRepository } from '../lib/repo.mjs';
import { newId } from '../lib/ids.mjs';
import { createServer } from '../mcp/src/server.mjs';
import { Session } from '../mcp/src/session.mjs';
import { MANIFEST_PATH, scaffold } from '../lib/scaffold.mjs';
import { EXPECTED_SCHEMA_VERSION, PLUGIN_VERSION } from '../lib/version.mjs';

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, '..', 'scripts', 'trout.mjs');

const BASE = process.env.TROUT_TEST_CONNECTION;
const SDK = process.env.TROUT_TEST_DOTNET;
const DB = `trout_test_${newId().toLowerCase()}`;
const withDb = (cs, db) => cs.replace(/(Database|Initial Catalog)\s*=\s*[^;]*/i, `Database=${db}`);

// Every request arrives signed in: who is looking is not what this suite is
// about, and a link is visible to anyone who can see the board.
const PROGRAM = `using System.Security.Claims;
using System.Text.Encodings.Web;
using Microsoft.AspNetCore.Authentication;
using Microsoft.Extensions.Options;

var builder = WebApplication.CreateBuilder(args);
builder.Services.AddAuthentication("Test").AddScheme<AuthenticationSchemeOptions, TestAuth>("Test", null);
builder.Services.AddTrout(builder.Configuration);
var app = builder.Build();
app.UseAuthentication();
app.UseAuthorization();
app.MapTrout("/trout");
app.Run();

public sealed class TestAuth : AuthenticationHandler<AuthenticationSchemeOptions>
{
    public TestAuth(IOptionsMonitor<AuthenticationSchemeOptions> o, ILoggerFactory l, UrlEncoder e) : base(o, l, e)
    {
    }

    protected override Task<AuthenticateResult> HandleAuthenticateAsync()
    {
        var claims = new List<Claim> { new Claim("oid", "00000000-0000-0000-0000-00000000da7a"), new Claim("name", "Dana Reviewer") };
        var identity = new ClaimsIdentity(claims, "Test");
        return Task.FromResult(AuthenticateResult.Success(
            new AuthenticationTicket(new ClaimsPrincipal(identity), "Test")));
    }
}
`;

describe('skills, links and upgrade', { skip: BASE ? false : 'set TROUT_TEST_CONNECTION to run' }, () => {
  let conn;
  let acme;           // repository scoped to acme, for looking behind the tools
  let agent;        // MCP client on acme
  let other;        // MCP client on a second app sharing the database
  let dana;         // a person, as the host app would have upserted them
  let board;
  const sessions = [];
  let dir;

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
    const client = new Client({ name: 'skills-test', version: '0.0.0' });
    await Promise.all([server.connect(a), client.connect(b)]);
    return client;
  }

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

  const refused = async (client, name, args) => {
    await assert.rejects(() => call(client, name, args), (e) => e.refusal === true);
    try { await call(client, name, args); } catch (e) { return e.message; }
    throw new Error('expected a refusal');
  };

  /** A task filed by a person, as the board's create endpoint would write it. */
  const filedByHand = (title) => acme.createTask({
    boardId: board.board_id,
    title,
    status: 'needs_triage',
    reporterId: dana,
    actorType: 'human',
    actorPrincipalId: dana,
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
    dir = await mkdtemp(join(tmpdir(), 'trout-skills-'));
  });

  after(async () => {
    for (const c of [agent, other]) await c?.close().catch(() => {});
    for (const s of sessions) await s.close().catch(() => {});
    if (conn) await conn.close();
    if (dir) await remove(dir, { recursive: true, force: true });
    const admin = await sqlserver.connect(withDb(BASE, 'master'));
    await admin.batch(`ALTER DATABASE [${DB}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${DB}];`);
    await admin.close();
  });

  // ----------------------------------------------------------- grooming --

  describe('grooming: a duplicate is linked, and the link shows on both tasks', () => {
    test('one link, read from both ends', async () => {
      const original = await call(agent, 'create_task', { title: 'CSV import drops the last row' });
      const copy = await call(agent, 'create_task', { title: 'Last row missing from the October import' });
      assert.equal(original.task_key, 'ACME-1');
      assert.equal(copy.task_key, 'ACME-2');

      const linked = await call(agent, 'link_tasks', {
        from: copy.task_key, to: original.task_key, link_type: 'duplicates',
      });
      assert.deepEqual(
        [linked.from, linked.link_type, linked.to, linked.action],
        ['ACME-2', 'duplicates', 'ACME-1', 'linked']
      );

      // The copy says it duplicates the original...
      const onCopy = await call(agent, 'get_task', { key: 'ACME-2' });
      assert.deepEqual(onCopy.links, [
        {
          link_type: 'duplicates', direction: 'outgoing', relation: 'duplicates',
          related_key: 'ACME-1', related_title: 'CSV import drops the last row', related_status: 'backlog',
        },
      ]);
      // ...and the original says it is duplicated by the copy, from the same row.
      // `relation` is the link as this task says it, so a reader does not have to
      // pair a stored type with a direction to work out which end it is on.
      const onOriginal = await call(agent, 'get_task', { key: 'ACME-1' });
      assert.deepEqual(onOriginal.links, [
        {
          link_type: 'duplicates', direction: 'incoming', relation: 'duplicated_by',
          related_key: 'ACME-2', related_title: 'Last row missing from the October import', related_status: 'backlog',
        },
      ]);

      // One row, not two: linking the other way round is the same fact stated
      // from the other end, so it must not write a second link.
      const rows = await conn.query(
        'SELECT task_id, related_task_id, link_type, deleted_at FROM trout_task_links WHERE app_id = @appId',
        { appId: acme.appId }
      );
      assert.equal(rows.length, 1);

      // Both tasks carry an event, each phrased from its own side, so a person
      // reading either one can see where it came from.
      const linkEvent = (t) => t.events.find((e) => e.field === 'link');
      assert.equal(linkEvent(onCopy).new_value, 'duplicates ACME-1');
      assert.equal(linkEvent(onOriginal).new_value, 'duplicated_by ACME-2');
      assert.ok([onCopy, onOriginal].every((t) => linkEvent(t).actor_type === 'agent'));
    });

    test('naming the inverse swaps the pair rather than writing a second row', async () => {
      const a = await call(agent, 'create_task', { title: 'Key Vault provider' });
      const b = await call(agent, 'create_task', { title: 'Deploy to staging behind Key Vault' });

      // "b is blocked by a" and "a blocks b" are the same row.
      const first = await call(agent, 'link_tasks', { from: b.task_key, to: a.task_key, link_type: 'blocked_by' });
      assert.deepEqual([first.from, first.to, first.action], [a.task_key, b.task_key, 'linked']);
      const again = await call(agent, 'link_tasks', { from: a.task_key, to: b.task_key, link_type: 'blocks' });
      assert.equal(again.action, 'already_linked');

      const onBlocked = await call(agent, 'get_task', { key: b.task_key });
      const link = onBlocked.links.find((l) => l.link_type === 'blocks');
      assert.equal(link.direction, 'incoming');
      assert.equal(link.relation, 'blocked_by');
      assert.equal(link.related_key, a.task_key);
    });

    test('relates_to reads the same from either end, so the mirror is the same link', async () => {
      const a = await call(agent, 'create_task', { title: 'Postgres dialect' });
      const b = await call(agent, 'create_task', { title: 'pg_advisory_lock in the runner' });
      await call(agent, 'link_tasks', { from: a.task_key, to: b.task_key, link_type: 'relates_to' });
      const mirrored = await call(agent, 'link_tasks', { from: b.task_key, to: a.task_key, link_type: 'relates_to' });
      assert.equal(mirrored.action, 'already_linked');

      const rows = await conn.query(
        'SELECT task_id, related_task_id FROM trout_task_links '
        + 'WHERE app_id = @appId AND link_type = @t AND deleted_at IS NULL',
        { appId: acme.appId, t: 'relates_to' }
      );
      assert.equal(rows.length, 1, 'a symmetric link is one row, not two');

      // And stored lower task_id first, whichever end asked for it. That is what
      // makes it one lookup: two agents linking the same pair in opposite
      // directions would otherwise each hold the range lock the other waits on,
      // and one of them would die a deadlock victim.
      assert.ok(rows[0].task_id.trim() < rows[0].related_task_id.trim(), 'the pair is stored in order');
    });

    test('a link to a deleted task is not a relationship any more', async () => {
      const kept = await call(agent, 'create_task', { title: 'Import runs nightly' });
      const going = await call(agent, 'create_task', { title: 'Filed twice by mistake' });
      await call(agent, 'link_tasks', { from: going.task_key, to: kept.task_key, link_type: 'duplicates' });
      assert.equal((await call(agent, 'get_task', { key: kept.task_key })).links.length, 1);

      // Nothing in the tools deletes a task; the column exists and a row can carry
      // it, and a key pointing at something nobody can open is not worth showing.
      await conn.exec(
        'UPDATE trout_tasks SET deleted_at = @now WHERE app_id = @appId AND task_key = @key',
        { appId: acme.appId, key: going.task_key, now: new Date() }
      );
      assert.deepEqual((await call(agent, 'get_task', { key: kept.task_key })).links, []);

      // The link row is untouched: unlinking is the deliberate act, and deleting
      // a task is not it.
      const row = await conn.queryOne(
        'SELECT l.deleted_at FROM trout_task_links l JOIN trout_tasks t ON t.task_id = l.task_id '
        + 'WHERE l.app_id = @appId AND t.task_key = @key AND l.link_type = @type',
        { appId: acme.appId, key: going.task_key, type: 'duplicates' }
      );
      assert.equal(row?.deleted_at ?? null, null);
    });

    test('removing a link soft-deletes it and takes it off both tasks', async () => {
      const a = await call(agent, 'create_task', { title: 'Epics in the detail view' });
      const b = await call(agent, 'create_task', { title: 'parent_id surfaced on a card' });
      await call(agent, 'link_tasks', { from: a.task_key, to: b.task_key, link_type: 'relates_to' });

      const off = await call(agent, 'link_tasks', {
        from: a.task_key, to: b.task_key, link_type: 'relates_to', remove: true,
      });
      assert.equal(off.action, 'unlinked');
      assert.equal((await call(agent, 'get_task', { key: a.task_key })).links.length, 0);
      assert.equal((await call(agent, 'get_task', { key: b.task_key })).links.length, 0);

      // Soft, not hard: the runtime login has no DELETE, and the history reads.
      // Either end will do to find it: a symmetric pair is stored in task_id
      // order, not in the order it was asked for.
      const pair = 'SELECT l.deleted_at FROM trout_task_links l '
        + 'JOIN trout_tasks t ON t.app_id = l.app_id AND t.task_id = l.task_id '
        + 'JOIN trout_tasks r ON r.app_id = l.app_id AND r.task_id = l.related_task_id '
        + 'WHERE l.app_id = @appId AND l.link_type = @type AND @key IN (t.task_key, r.task_key)';
      const row = await conn.queryOne(pair, { appId: acme.appId, key: a.task_key, type: 'relates_to' });
      assert.ok(row?.deleted_at, 'the row is still there, marked deleted');

      // And re-linking clears it on the same row rather than adding another.
      const back = await call(agent, 'link_tasks', { from: a.task_key, to: b.task_key, link_type: 'relates_to' });
      assert.equal(back.action, 'linked');
      const rows = await conn.query(pair, { appId: acme.appId, key: a.task_key, type: 'relates_to' });
      assert.equal(rows.length, 1);
    });

    test('removing a link that was never there changes nothing', async () => {
      const answer = await call(agent, 'link_tasks', {
        from: 'ACME-1', to: 'ACME-4', link_type: 'blocks', remove: true,
      });
      assert.equal(answer.action, 'not_linked');
    });

    test('a task cannot be linked to itself, and an unknown type is refused', async () => {
      assert.match(
        await refused(agent, 'link_tasks', { from: 'ACME-1', to: 'ACME-1', link_type: 'relates_to' }),
        /cannot be linked to itself/
      );
      // The enum catches this at the tool boundary, before the repository.
      await assert.rejects(() => call(agent, 'link_tasks', { from: 'ACME-1', to: 'ACME-2', link_type: 'caused_by' }));
    });

    test('another app cannot link to this one\'s tasks', async () => {
      const theirs = await call(other, 'create_task', { title: 'Initech rota clash' });
      assert.match(
        await refused(other, 'link_tasks', { from: theirs.task_key, to: 'ACME-1', link_type: 'relates_to' }),
        /No task ACME-1/
      );
    });
  });

  // ------------------------------------------------------------- triage --

  describe('triage: a full inbox', () => {
    let filed;

    before(async () => {
      // What a working day leaves behind: three tasks filed from the board, a
      // comment asking for something the UI will not let a person do, and a
      // task that has been sitting in in_progress since the spring.
      filed = [];
      for (const title of [
        'Export runs twice when the page is refreshed',
        'Column labels should say Ready, not Todo',
        'Test task from my laptop',
      ]) filed.push(await filedByHand(title));

      await acme.addComment(filed[0].task_key, 'This is costing us every Monday - can it be urgent?', {
        actorType: 'human', authorPrincipalId: dana,
      });

      const old = new Date(Date.now() - 40 * 86400000);
      const stale = await acme.createTask({
        boardId: board.board_id, title: 'Legacy resolver for the old sign-in', status: 'in_progress',
        priority: 'high', createdAt: old, actorType: 'agent',
      });
      await conn.exec(
        'UPDATE trout_tasks SET updated_at = @old WHERE app_id = @appId AND task_key = @key',
        { appId: acme.appId, key: stale.task_key, old }
      );
    });

    test('list_changes shows what people did, grouped by task, with the comments inline', async () => {
      const feed = await call(agent, 'list_changes', { since: new Date(0).toISOString() });
      const keys = feed.tasks.map((t) => t.task_key);
      for (const f of filed) assert.ok(keys.includes(f.task_key), `${f.task_key} is in the feed`);

      const asked = feed.tasks.find((t) => t.task_key === filed[0].task_key);
      const comment = asked.changes.find((c) => c.field === 'comment');
      assert.equal(comment.comment, 'This is costing us every Monday - can it be urgent?');
      assert.equal(comment.actor, 'Dana Reviewer');
      // Default is human: what happened while the agent was away, not its own work.
      assert.ok(feed.tasks.every((t) => t.changes.every((c) => c.actor_type === 'human')));
    });

    test('board_summary gives triage the inbox, the blocked work and the stale work', async () => {
      const s = await call(agent, 'board_summary', {});
      assert.equal(s.board, 'default');
      assert.equal(s.counts.needs_triage, 3);
      assert.equal(s.needs_triage.length, 3);
      // Oldest first: the one that has been ignored longest is the one to answer.
      assert.deepEqual(s.needs_triage.map((t) => t.task_key), filed.map((f) => f.task_key));
      assert.equal(s.needs_triage[0].reporter, 'Dana Reviewer');

      const stale = s.stale.find((t) => t.title === 'Legacy resolver for the old sign-in');
      assert.ok(stale, 'a task untouched for 40 days is stale');
      assert.equal(stale.status, 'in_progress');
      assert.ok(stale.idle_days >= 39);

      // Every canonical status is counted, zeros included: "todo: 0" says
      // something, a missing key says nothing.
      assert.equal(s.counts.todo, 0);
      assert.ok(s.open > 0 && s.total >= s.open);
      assert.ok(s.unprioritised >= 3, 'work nobody has prioritised is counted');
    });

    test('a blocked task reports what is blocking it, and a blocked task with nothing linked says so', async () => {
      const blocker = await call(agent, 'create_task', { title: 'Tenant admin assigns Trout.Approver' });
      const stuck = await call(agent, 'create_task', { title: 'Approve button for reviewers' });
      await call(agent, 'move_task', { key: stuck.task_key, status: 'blocked' });
      await call(agent, 'link_tasks', { from: blocker.task_key, to: stuck.task_key, link_type: 'blocks' });

      const orphan = await call(agent, 'create_task', { title: 'Waiting on something nobody wrote down' });
      await call(agent, 'move_task', { key: orphan.task_key, status: 'blocked' });

      const s = await call(agent, 'board_summary', {});
      const withBlocker = s.blocked.find((t) => t.task_key === stuck.task_key);
      assert.deepEqual(withBlocker.blocked_by.map((b) => b.task_key), [blocker.task_key]);
      assert.equal(withBlocker.blocked_by[0].status, 'backlog');

      const without = s.blocked.find((t) => t.task_key === orphan.task_key);
      assert.deepEqual(without.blocked_by, [], 'blocked by nothing is the interesting case, not a gap');
      assert.equal(without.status, 'blocked');
    });

    test('work with a live blocker is blocked whatever column it is in', async () => {
      const blocker = await call(agent, 'create_task', { title: 'Decide the export file format' });
      const moving = await call(agent, 'create_task', { title: 'Write the export' });
      await call(agent, 'move_task', { key: moving.task_key, status: 'todo' });
      await call(agent, 'link_tasks', { from: blocker.task_key, to: moving.task_key, link_type: 'blocks' });

      const s = await call(agent, 'board_summary', {});
      const stuck = s.blocked.find((t) => t.task_key === moving.task_key);
      assert.ok(stuck, 'a todo task behind unfinished work is stuck, whatever its column says');
      assert.equal(stuck.status, 'todo');
      assert.deepEqual(stuck.blocked_by.map((b) => b.task_key), [blocker.task_key]);

      // Once the blocker is finished it is not blocking anything, so the task
      // drops off the list: the column is the only thing that would still say
      // blocked, and this one does not.
      await call(agent, 'move_task', {
        key: blocker.task_key,
        status: 'done',
        instruction: 'Dana in standup: format is settled, close it.',
      });
      const after = await call(agent, 'board_summary', {});
      assert.equal(after.blocked.find((t) => t.task_key === moving.task_key), undefined);
    });

    test('triage clears the inbox: prioritise, label, promote, and cancel the test task', async () => {
      const before = await call(agent, 'board_summary', {});
      const inbox = before.needs_triage.map((t) => t.task_key);

      await call(agent, 'update_task', { key: inbox[0], priority: 'urgent', add_labels: ['export', 'bug'] });
      await call(agent, 'move_task', { key: inbox[0], status: 'todo', position: 'top' });
      await call(agent, 'comment', { key: inbox[0], body: 'Raised to urgent as asked in the comment. Promoted to todo.' });

      await call(agent, 'update_task', { key: inbox[1], priority: 'low', add_labels: ['copy'] });
      await call(agent, 'move_task', { key: inbox[1], status: 'todo' });

      // A test task from a developer machine. Every environment shares one task
      // database, deliberately, so this is expected - and cancelling needs no
      // instruction from anybody.
      await call(agent, 'comment', { key: inbox[2], body: 'Cancelled at triage: filed from a developer machine.' });
      await call(agent, 'move_task', { key: inbox[2], status: 'cancelled' });

      const after = await call(agent, 'board_summary', {});
      assert.equal(after.counts.needs_triage, 0, 'nothing is left sitting in the inbox');
      assert.deepEqual(after.needs_triage, []);
      assert.equal(after.counts.cancelled, 1);

      const promoted = await call(agent, 'get_task', { key: inbox[0] });
      assert.equal(promoted.status, 'todo');
      assert.equal(promoted.priority, 'urgent');
      assert.deepEqual(promoted.labels.slice().sort(), ['bug', 'export']);
    });

    test('triage still cannot close its own work', async () => {
      const mine = await call(agent, 'create_task', { title: 'Something the agent thinks it finished' });
      assert.match(
        await refused(agent, 'move_task', { key: mine.task_key, status: 'done' }),
        /instruction/i
      );
    });
  });

  // ------------------------------------------------------------ upgrade --

  describe('/trout:upgrade', () => {
    let repoDir;
    let projectDir;
    let configPath;

    const upgrade = (args = []) => run(process.execPath, [CLI, 'upgrade', ...args], {
      cwd: repoDir,
      env: { ...process.env, TROUT_CONFIG: configPath },
    });

    before(async () => {
      repoDir = join(dir, 'host');
      projectDir = join(repoDir, 'Web');
      await mkdir(projectDir, { recursive: true });
      await mkdir(join(repoDir, '.git'), { recursive: true });
      await writeFile(
        join(projectDir, 'Web.csproj'),
        '<Project Sdk="Microsoft.NET.Sdk.Web">\n  <PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>\n</Project>\n'
      );
      configPath = join(dir, 'host.trout.json');
      await writeFile(configPath, `${JSON.stringify({
        ...configFor('acme'),
        appName: 'Acme',
        keyPrefix: 'ACME',
        hostRepoPath: repoDir,
      }, null, 2)}\n`);
    });

    test('a first run writes every generated file and records a hash for each', async () => {
      const { stdout } = await upgrade();
      assert.match(stdout, /Upgraded from a build that recorded no manifest/);
      assert.match(stdout, new RegExp(`to ${PLUGIN_VERSION.replace(/\./g, '\\.')}`));
      assert.match(stdout, /Every generated file is on this build/);

      const manifest = JSON.parse(await readFile(join(projectDir, MANIFEST_PATH), 'utf8'));
      assert.equal(manifest.pluginVersion, PLUGIN_VERSION);
      assert.ok(Object.keys(manifest.files).length > 5);
    });

    test('running it again changes nothing', async () => {
      const { stdout } = await upgrade();
      assert.match(stdout, /0 created, 0 updated/);
      assert.match(stdout, new RegExp(`from ${PLUGIN_VERSION.replace(/\./g, '\\.')} \\(schema \\d+\\)`));
    });

    test('it refuses to clobber a generated file that has been edited locally', async () => {
      const manifestPath = join(projectDir, MANIFEST_PATH);
      const read = async () => JSON.parse(await readFile(manifestPath, 'utf8'));

      // Written by an older build, so "what this run did not finish" is visible
      // as a version rather than as this one repeated.
      const before = await read();
      await writeFile(manifestPath, `${JSON.stringify({ ...before, pluginVersion: '0.6.0' }, null, 2)}\n`);

      const edited = join(projectDir, 'Trout', 'TroutRepository.cs');
      const original = await readFile(edited, 'utf8');
      await writeFile(edited, `${original}\n// a local fix somebody made in a hurry\n`);

      const err = await upgrade().then(() => null, (e) => e);
      assert.ok(err, 'a refusal is a failure, not a line in a list');
      assert.equal(err.code, 3);
      assert.match(err.stderr, /REFUSED: 1 generated file/);
      assert.match(err.stderr, /Trout\/TroutRepository\.cs/);
      assert.match(err.stderr, /Trout\/App\//);
      assert.match(err.stdout, /Upgrade from 0\.6\.0 .* is unfinished/);

      // Left exactly as it was: the edit wins until a human decides otherwise.
      assert.equal(await readFile(edited, 'utf8'), `${original}\n// a local fix somebody made in a hurry\n`);

      // Its recorded hash still describes what trout wrote, so the next run makes
      // the same judgement rather than adopting the edit...
      const manifest = await read();
      assert.ok(manifest.files['Trout/TroutRepository.cs'].sha256);
      // ...and the header still says the build that file is really on, with this
      // run recorded as the one it did not reach. Moving the version anyway would
      // have the next run report an upgrade from this version to this version.
      assert.equal(manifest.pluginVersion, '0.6.0');
      assert.equal(manifest.incomplete.attemptedPluginVersion, PLUGIN_VERSION);
      assert.deepEqual(manifest.incomplete.refused, ['Trout/TroutRepository.cs']);

      // A re-run says so before it says anything else.
      const second = await upgrade().then(() => null, (e) => e);
      assert.match(second.stdout, new RegExp(`last run stopped short of ${PLUGIN_VERSION.replace(/\./g, '\\.')}`));

      // Restoring it finishes the upgrade, which is what the message says to do.
      await writeFile(edited, original);
      const { stdout } = await upgrade();
      assert.match(stdout, /0 refused/);
      const done = await read();
      assert.equal(done.pluginVersion, PLUGIN_VERSION);
      assert.equal(done.incomplete, undefined, 'a finished upgrade records nothing outstanding');
    });

    test('a file left over from an earlier build is named, every run, until it goes', async () => {
      const manifestPath = join(projectDir, MANIFEST_PATH);
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      const gone = 'Trout/TroutLegacyThing.cs';

      // What a dropped template leaves behind: a file this build has no template
      // for, on disk and in the manifest, still compiled into the host project.
      await writeFile(join(projectDir, 'Trout', 'TroutLegacyThing.cs'), '// from the build before this one\n');
      manifest.files[gone] = { owner: 'trout', sha256: 'whatever the last build wrote' };
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

      const first = await upgrade();
      assert.match(first.stderr, /LEFT OVER: 1 file/);
      assert.match(first.stderr, /Trout\/TroutLegacyThing\.cs/);
      assert.match(first.stdout, /1 left over from an earlier build/);

      // Said once is said to nobody: the entry stays, so every run repeats it.
      const again = await upgrade();
      assert.match(again.stderr, /LEFT OVER: 1 file/);
      assert.ok(JSON.parse(await readFile(manifestPath, 'utf8')).files[gone], 'the record is what keeps it reported');

      // And nothing here deleted it - that is the human's call.
      await remove(join(projectDir, 'Trout', 'TroutLegacyThing.cs'));
      const after = await upgrade();
      assert.doesNotMatch(after.stderr, /LEFT OVER/);
      assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).files[gone], undefined);
    });

    test('an app-owned file is never regenerated, however it has been edited', async () => {
      const resolver = join(projectDir, 'Trout', 'App', 'AppTroutUserResolver.cs');
      const mine = '// entirely my own resolver now\n';
      await writeFile(resolver, mine);
      const { stdout } = await upgrade();
      assert.equal(await readFile(resolver, 'utf8'), mine);
      assert.match(stdout, /app-owned, kept as it is/);
      assert.match(stdout, /0 refused/);
    });

    test('a dry run reports without writing', async () => {
      const edited = join(projectDir, 'Trout', 'TroutStyles.cs');
      const original = await readFile(edited, 'utf8');
      await writeFile(edited, `${original}\n// edited\n`);
      const err = await upgrade(['--dry-run']).then(() => null, (e) => e);
      assert.equal(err.code, 3, 'a dry run still reports the refusal as a failure');
      assert.match(err.stdout, /dry run: nothing written/);
      assert.equal(await readFile(edited, 'utf8'), `${original}\n// edited\n`);
      await writeFile(edited, original);
    });

    test('it never migrates: the database is only read', async () => {
      const before = await conn.queryOne('SELECT schema_version FROM trout_meta');
      await upgrade();
      const after = await conn.queryOne('SELECT schema_version FROM trout_meta');
      assert.equal(String(after.schema_version), String(before.schema_version));
    });
  });

  // ------------------------------------------------------------- the page --
  // The link is one row, and every reader unions both directions. That the
  // board's C# does it too - separately, from the same row - is the half of
  // "shows on both tasks" that only exists in the scaffold.

  describe('the link on the board', { skip: SDK ? false : 'set TROUT_TEST_DOTNET=1 to run (this one builds and runs a host app)' }, () => {
    let hostDir;
    let host;
    let origin;
    let copy;
    let original;
    let blocker;
    const log = [];

    const get = async (path) => {
      const res = await fetch(new URL(path, origin), { redirect: 'manual' });
      assert.equal(res.status, 200, `${path} answered ${res.status}`);
      return res.text();
    };

    /** The Related section of a task page, so a relation is read where a person reads it. */
    const linksIn = (html) => {
      const section = /<h2>Related<\/h2>([\s\S]*?)<\/section>/.exec(html);
      if (!section) return [];
      return [...section[1].matchAll(/<span class="t-muted">([^<]+)<\/span>[\s\S]*?<span class="t-key">([^<]+)</g)]
        .map((m) => `${m[1].trim()} ${m[2].trim()}`);
    };

    before(async () => {
      // A fresh app, so the page shows this suite's links and nothing else.
      const web = new TroutRepository(conn);
      await web.upsertApp({ slug: 'linkhost', name: 'Link Host' });
      const b = await web.ensureBoard({ slug: 'default', name: 'Link Host', keyPrefix: 'LK' });
      const make = (title) => web.createTask({ boardId: b.board_id, title, actorType: 'agent' });
      original = await make('CSV import drops the last row');
      copy = await make('Last row missing from the October import');
      blocker = await make('Tenant admin assigns Trout.Approver');
      await web.linkTasks(copy.task_key, original.task_key, 'duplicates');
      await web.linkTasks(blocker.task_key, original.task_key, 'blocks');

      hostDir = await mkdtemp(join(tmpdir(), 'trout-link-'));
      const sh = (cmd, args) => execFileSync(cmd, args, { cwd: hostDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      sh('dotnet', ['new', 'web', '-f', 'net8.0', '-n', 'LinkHost', '-o', '.']);
      sh('dotnet', ['add', 'package', 'Microsoft.Data.SqlClient', '--version', '6.0.1']);
      await scaffold({ projectDir: hostDir, pluginVersion: PLUGIN_VERSION, schemaVersion: EXPECTED_SCHEMA_VERSION });
      await writeFile(join(hostDir, 'Program.cs'), PROGRAM);

      const port = await freePort();
      origin = `http://127.0.0.1:${port}`;
      host = spawn('dotnet', ['run', '--no-launch-profile', '--urls', origin], {
        cwd: hostDir,
        env: {
          ...process.env,
          ASPNETCORE_ENVIRONMENT: 'Development',
          ConnectionStrings__TroutDb: withDb(BASE, DB),
          Trout__AppSlug: 'linkhost',
          Trout__BoardSlug: 'default',
          Trout__DeploymentLabel: 'test-runner',
          Trout__PollSeconds: '0',
          Trout__Claims__ExternalId: 'oid',
          Trout__Claims__DisplayName: 'name',
          Trout__Claims__Role: 'roles',
        },
      });
      host.stdout.on('data', (d) => log.push(String(d)));
      host.stderr.on('data', (d) => log.push(String(d)));
      await waitForBoard(origin, host, log);
    });

    after(async () => {
      if (host && host.exitCode === null) {
        const ended = new Promise((r) => host.once('exit', r));
        host.kill();
        await ended;
      }
      if (hostDir) await remove(hostDir, { recursive: true, force: true, maxRetries: 3 });
    });

    test('one link is read from both ends, each side in its own words', async () => {
      const onCopy = await get(`/trout/default/tasks/${copy.task_key}`);
      assert.deepEqual(linksIn(onCopy), [`Duplicates ${original.task_key}`]);

      const onOriginal = await get(`/trout/default/tasks/${original.task_key}`);
      assert.deepEqual(
        linksIn(onOriginal).sort(),
        [`Blocked by ${blocker.task_key}`, `Duplicated by ${copy.task_key}`]
      );

      // Each side links to the other, so a duplicate is one click from the task
      // that survived it.
      assert.match(onCopy, new RegExp(`href="[^"]*/tasks/${original.task_key}"`));
      assert.match(onOriginal, new RegExp(`href="[^"]*/tasks/${copy.task_key}"`));
    });

    test('the history says what happened, not the field name', async () => {
      const onCopy = await get(`/trout/default/tasks/${copy.task_key}`);
      assert.match(onCopy, /linked this: duplicates LK-\d+/);
      assert.doesNotMatch(onCopy, /changed link/);

      const onOriginal = await get(`/trout/default/tasks/${original.task_key}`);
      assert.match(onOriginal, /linked this: duplicated by LK-\d+/);
      assert.match(onOriginal, /linked this: blocked by LK-\d+/);
    });
  });
});

/** A port nothing is listening on. Asked for and given up again, which is as good as it gets. */
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createSocketServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/** Wait for the host to build, start and serve the board. Its output is the error message if it never does. */
async function waitForBoard(origin, host, log) {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    if (host.exitCode !== null) throw new Error(`the host app exited (${host.exitCode}):\n${log.join('')}`);
    try {
      const res = await fetch(new URL('/trout/default', origin), { redirect: 'manual' });
      if (res.status < 500) {
        await res.arrayBuffer();
        return;
      }
      await res.arrayBuffer();
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`the host app never served the board:\n${log.join('')}`);
}
