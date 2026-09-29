// Releases: the agent creates a release from commits, and the badge
// appears on every linked card.
//
// Two halves, because the thing being checked spans both. The agent's half is
// the release tools against a real SQL Server: keys read out of a commit range,
// tasks linked, environments stamped, and the deployment state that comes back
// derived from those rows rather than stored on the task. The board's half is
// the badge itself, which only exists in the scaffolded C#, so - as in the attachments suite -
// a throwaway web project is scaffolded, run against the same database behind a
// stub sign-in, and read over HTTP.
//
// The database half needs TROUT_TEST_CONNECTION. The board half also needs
// TROUT_TEST_DOTNET=1 (the .NET SDK, a package restore and a build).

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createServer as createSocketServer } from 'node:net';
import { mkdtemp, rm as rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import * as sqlserver from '../lib/dialects/sqlserver.mjs';
import { bootstrap, applyPending, LOCK_NAME } from '../lib/migrate.mjs';
import { TroutRepository } from '../lib/repo.mjs';
import { newId } from '../lib/ids.mjs';
import { scaffold } from '../lib/scaffold.mjs';
import { EXPECTED_SCHEMA_VERSION, PLUGIN_VERSION } from '../lib/version.mjs';
import { createServer as createMcpServer } from '../mcp/src/server.mjs';
import { Session } from '../mcp/src/session.mjs';

const BASE = process.env.TROUT_TEST_CONNECTION;
const SDK = process.env.TROUT_TEST_DOTNET;
const DB = `trout_rel_${newId().toLowerCase()}`;
const withDb = (cs, db) => cs.replace(/(Database|Initial Catalog)\s*=\s*[^;]*/i, `Database=${db}`);

// Deployment days are shown as "12 Sep", so the dates here are in the current
// year and the expected text is built the same way the page builds it.
const YEAR = new Date().getUTCFullYear();
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const day = (d) => `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
const TO_STAGING = new Date(Date.UTC(YEAR, 8, 11, 9, 0));
const TO_PRODUCTION = new Date(Date.UTC(YEAR, 8, 12, 16, 30));
const HOTFIX_STAGING = new Date(Date.UTC(YEAR, 9, 1, 8, 0));
// Deployed and then undone. Relative to now, and in the past, because the point
// of it is that a redeploy today gets today's date rather than this one.
const HOTFIX_PRODUCTION = new Date(Date.now() - 3 * 864e5);

/** A commit range as the agent would paste it: keys, other systems' keys, and lines with neither. */
const COMMITS = `
8b4e7ed RL-1 stop the export dropping the last row
fad433a Merge pull request #12 from feature/rl-2-rounding (RL-2 rounding on invoice totals)
54f793e JIRA-9 nothing to do with this app
be44779 RL-404 a key for a task nobody ever filed
e135225 tidy the readme
1a2b3c4 RL-1 follow-up: the same task again
`;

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

// Every request arrives signed in, because who is looking is not what this suite
// is about: the derived badge is visible to everyone who can see the board.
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

describe('releases, and the badge derived from them', { skip: BASE ? false : 'set TROUT_TEST_CONNECTION to run' }, () => {
  let conn;
  let repo;        // the releasehost repository, for looking behind the tools
  let board;
  let agent;       // trout-mcp on releasehost
  let other;       // a second app sharing the database
  const sessions = [];

  const call = async (client, name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const text = res.content[0].text;
    if (res.isError) throw Object.assign(new Error(text), { refusal: true });
    return JSON.parse(text);
  };

  const ask = (name, args) => call(agent, name, args);

  /** The badge the agent sees for one task: exactly what the board derives. */
  const badge = async (key) => (await ask('get_task', { key })).deployment;

  async function clientFor(appSlug) {
    const session = new Session({
      dialect: 'sqlserver',
      connectionString: withDb(BASE, DB),
      appSlug,
      boardSlug: 'default',
      deploymentLabel: 'test-runner',
      environments: ['staging', 'production'],
    });
    sessions.push(session);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'releases-test', version: '0.0.0' });
    await Promise.all([createMcpServer(session).connect(a), client.connect(b)]);
    return client;
  }

  before(async () => {
    const admin = await sqlserver.connect(withDb(BASE, 'master'));
    await admin.batch(`CREATE DATABASE [${DB}]`);
    await admin.close();

    conn = await sqlserver.connect(withDb(BASE, DB));
    await conn.acquireLock(LOCK_NAME);
    await bootstrap(conn, 'sqlserver');
    await applyPending(conn, 'sqlserver');
    await conn.releaseLock(LOCK_NAME);

    repo = new TroutRepository(conn);
    await repo.upsertApp({ slug: 'releasehost', name: 'Release Host' });
    board = await repo.ensureBoard({ slug: 'default', name: 'Release Host', keyPrefix: 'RL' });

    const initech = new TroutRepository(conn);
    await initech.upsertApp({ slug: 'initech', name: 'Initech' });
    await initech.ensureBoard({ slug: 'default', name: 'Initech', keyPrefix: 'INI' });

    for (const title of [
      'Export drops the last row',            // RL-1: shipped, twice over
      'Rounding on invoice totals',  // RL-2: shipped
      'Nothing has shipped this yet',         // RL-3: never in a release
      'Hotfix: page numbers on the PDF',   // RL-4: shipped later, to staging only
    ]) {
      await repo.createTask({ boardId: board.board_id, title, status: 'todo' });
    }

    agent = await clientFor('releasehost');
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

  test('a release is opened from a commit range, and links the keys that are really tasks', async () => {
    const release = await ask('create_release', {
      label: '2026.9.3',
      notes: 'The September batch.',
      commits: COMMITS,
    });
    assert.equal(release.created, true);
    assert.deepEqual(release.linked, ['RL-1', 'RL-2'], 'in the order they appear, and each one once');
    assert.deepEqual(release.not_found, ['RL-404'],
      'a key with no task behind it is reported, not thrown: one stale key must not cost the release');

    // JIRA-9 is another system's key and RL-3 is in none of the commits, so
    // neither is in the release. A commit with no key is invisible here, which is
    // why keys are mandatory in commit messages.
    const [open] = (await ask('list_releases', { release: '2026.9.3' })).releases;
    assert.deepEqual(open.tasks.map((t) => t.task_key), ['RL-1', 'RL-2']);
    assert.deepEqual(open.environments, [], 'opened, and not yet on its way anywhere');

    // Nothing has been deployed, so nothing has a badge yet.
    assert.equal(await badge('RL-1'), null);
  });

  test('a commit range with no keys in it is refused rather than opened empty', async () => {
    // The case the whole scheme exists to catch. Opening an empty release here
    // would report "linked: []" as a success and let the deploy ship invisibly,
    // so the refusal says what to do about it instead.
    await assert.rejects(
      ask('create_release', { label: '2026.9.4', commits: 'e135225 tidy the readme\n54f793e JIRA-9 not ours' }),
      /None of those commits names a task.*RL-123/s
    );
    assert.deepEqual((await ask('list_releases', { release: '2026.9.4' })).releases, [],
      'and nothing was opened on the way to refusing');

    // A key that is padded is the same key: RL-004 is the task RL-4, and
    // reporting it as missing would be reporting a task that is plainly there.
    const padded = await ask('create_release', { label: '2026.9.5', commits: '9a8b7c6 RL-004 the same task, padded' });
    assert.deepEqual(padded.linked, ['RL-4']);
  });

  test('a release label is not reused by accident, and extending one is idempotent', async () => {
    await assert.rejects(
      ask('create_release', { label: '2026.9.3', tasks: ['RL-3'] }),
      /already exists/,
      'a second release under the same label would be two batches reported as one'
    );
    const again = await ask('create_release', { label: '2026.9.3', tasks: ['RL-1'], extend: true });
    assert.equal(again.created, false);
    assert.deepEqual(again.linked, []);
    assert.deepEqual(again.already_linked, ['RL-1']);

    const [open] = (await ask('list_releases', { release: '2026.9.3' })).releases;
    assert.equal(open.tasks.length, 2, 'and nothing was linked twice');
  });

  test('stamping an environment is what puts the badge on every task in the release', async () => {
    const staging = await ask('set_release_environment', {
      release: '2026.9.3', environment: 'staging', deployed_at: TO_STAGING.toISOString(),
    });
    assert.equal(staging.status, 'deployed');
    assert.equal(staging.pipeline_rank, 1, 'ranked by this project\'s pipeline');
    assert.deepEqual(staging.tasks, ['RL-1', 'RL-2']);

    for (const key of ['RL-1', 'RL-2']) {
      const dep = await badge(key);
      assert.equal(dep.environment, 'staging');
      assert.equal(dep.release_label, '2026.9.3');
      assert.equal(new Date(dep.deployed_at).toISOString(), TO_STAGING.toISOString());
    }
    assert.equal(await badge('RL-3'), null, 'a task in no release has no badge');

    // Further along the pipeline, so the badge moves; the staging row stays,
    // because a release is where it has been as well as where it is.
    await ask('set_release_environment', {
      release: '2026.9.3', environment: 'production', deployed_at: TO_PRODUCTION.toISOString(),
    });
    assert.equal((await badge('RL-1')).environment, 'production');
    const [shipped] = (await ask('list_releases', { release: '2026.9.3' })).releases;
    assert.deepEqual(shipped.environments.map((e) => e.environment), ['staging', 'production']);
  });

  test('a release that has landed cannot be extended, because the badge comes through it', async () => {
    // The one way a derived badge can still lie: the task would be in a release
    // that reached production, so it would read "production" without ever having
    // been in that build. Refused, and the agent is told to open a new release.
    await assert.rejects(
      ask('create_release', { label: '2026.9.3', tasks: ['RL-3'], extend: true }),
      /already been deployed to production, staging.*Open a new release/s
    );
    assert.equal(await badge('RL-3'), null);

    // Extending one that has not been anywhere yet is still how work joins a
    // release after it was opened - which is what the earlier test does.
    const [open] = (await ask('list_releases', { release: '2026.9.3' })).releases;
    assert.equal(open.tasks.length, 2, 'and the refusal left the release as it was');
  });

  test('the furthest environment wins, whichever release got there', async () => {
    // A hotfix that carries RL-1 along with it, and only reaches staging.
    const hotfix = await ask('create_release', { label: '2026.10.1', tasks: ['RL-4', 'RL-1'] });
    assert.deepEqual(hotfix.linked, ['RL-4', 'RL-1']);
    await ask('set_release_environment', {
      release: '2026.10.1', environment: 'staging', deployed_at: HOTFIX_STAGING.toISOString(),
    });

    assert.equal((await badge('RL-1')).environment, 'production',
      'a later release that got less far does not move the badge back');
    assert.equal((await badge('RL-4')).environment, 'staging');

    const task = await ask('get_task', { key: 'RL-1' });
    assert.deepEqual(task.releases.map((r) => r.label), ['2026.10.1', '2026.9.3'], 'newest first');
  });

  test('a deploy that has not landed, or has been undone, is not a place the work is', async () => {
    await ask('set_release_environment', { release: '2026.10.1', environment: 'production', status: 'deploying' });
    assert.equal((await badge('RL-4')).environment, 'staging', 'on its way is not there');

    await ask('set_release_environment', {
      release: '2026.10.1', environment: 'production', deployed_at: HOTFIX_PRODUCTION.toISOString(),
    });
    assert.equal((await badge('RL-4')).environment, 'production');

    // Derived, never stored: undoing the deploy is one row changing, and the
    // badge follows it with nothing to keep in sync.
    await ask('set_release_environment', { release: '2026.10.1', environment: 'production', status: 'rolled_back' });
    assert.equal((await badge('RL-4')).environment, 'staging');
    const [hotfix] = (await ask('list_releases', { release: '2026.10.1' })).releases;
    const prod = hotfix.environments.find((e) => e.environment === 'production');
    assert.equal(prod.status, 'rolled_back');
    assert.equal(new Date(prod.deployed_at).toISOString(), HOTFIX_PRODUCTION.toISOString(),
      'and the history keeps when it did land');

    // Going back is a new deploy, not the old one resumed. Keeping the date of
    // the deploy that was undone would have the badge say the work has been in
    // production since before it was taken out of it.
    const again = await ask('set_release_environment', { release: '2026.10.1', environment: 'production' });
    assert.ok(new Date(again.deployed_at) > HOTFIX_PRODUCTION, 'today, not the date of the deploy that was undone');
    assert.equal((await badge('RL-4')).environment, 'production');
    await ask('set_release_environment', { release: '2026.10.1', environment: 'production', status: 'rolled_back' });
    assert.equal((await badge('RL-4')).environment, 'staging');

    // Caught by the tool's schema before the repository sees it, and the refusal
    // names the five it accepts rather than saying "invalid".
    await assert.rejects(
      ask('set_release_environment', { release: '2026.10.1', environment: 'production', status: 'shipped' }),
      /"pending"\|"deploying"\|"deployed"\|"failed"\|"rolled_back"/
    );
    await assert.rejects(
      ask('set_release_environment', { release: 'never-happened', environment: 'staging' }),
      /No release "never-happened"/
    );
  });

  test('an environment the pipeline does not name ranks below the ones it does', async () => {
    const odd = await ask('set_release_environment', {
      release: '2026.10.1', environment: 'sams-laptop',
    });
    assert.equal(odd.pipeline_rank, 0);
    assert.equal((await badge('RL-4')).environment, 'staging', 'off the pipeline, not past the end of it');

    // Unless the agent says where it goes, which is the escape hatch for a
    // pipeline the config has not caught up with.
    await ask('set_release_environment', { release: '2026.10.1', environment: 'ring-4', rank: 9 });
    assert.equal((await badge('RL-4')).environment, 'ring-4');
    await ask('set_release_environment', { release: '2026.10.1', environment: 'ring-4', status: 'rolled_back' });
    assert.equal((await badge('RL-4')).environment, 'staging');
  });

  test('shipping shows up in the task\'s own history and in the feed', async () => {
    const task = await ask('get_task', { key: 'RL-2' });
    const shipped = task.events.filter((e) => ['release', 'deployment'].includes(e.field));
    assert.deepEqual(
      shipped.map((e) => `${e.field}:${e.new_value}`),
      ['release:2026.9.3', 'deployment:staging', 'deployment:production'],
      'the task says which release took it where, and when'
    );
    assert.ok(shipped.every((e) => e.actor_type === 'agent'));

    // And work coming back out of an environment is history too. The badge drops
    // when a deploy is rolled back, so a trail of arrivals alone would leave
    // every drop unexplained - written as a removal, old value and no new one.
    const hotfixed = await ask('get_task', { key: 'RL-4' });
    assert.deepEqual(
      hotfixed.events.filter((e) => e.field === 'deployment').map((e) => `${e.old_value ?? ''}>${e.new_value ?? ''}`),
      [
        '>staging',
        '>production', 'production>',     // deployed, then rolled back
        '>production', 'production>',     // deployed again, and undone again
        '>sams-laptop',
        '>ring-4', 'ring-4>',
      ]
    );

    // The deploy is the agent's work, so a feed of what people did leaves it out.
    const human = await ask('list_changes', { since: '2000-01-01T00:00:00Z', limit: 1000 });
    assert.ok(!human.tasks.some((t) => t.changes.some((c) => c.field === 'deployment')));
    const all = await ask('list_changes', { since: '2000-01-01T00:00:00Z', actor: 'agent', limit: 1000 });
    assert.ok(all.tasks.some((t) => t.changes.some((c) => c.field === 'deployment')));
  });

  test('the badge comes back with a list of tasks, and only for tasks that have shipped', async () => {
    const { tasks } = await ask('list_tasks', { limit: 500 });
    const by = Object.fromEntries(tasks.map((t) => [t.task_key, t.deployment?.environment ?? null]));
    assert.deepEqual(by, { 'RL-1': 'production', 'RL-2': 'production', 'RL-3': null, 'RL-4': 'staging' });
  });

  test('releases stop at the app boundary, like every other query', async () => {
    assert.deepEqual((await call(other, 'list_releases', {})).releases, [],
      'the other app shares the database and sees none of this');
    await assert.rejects(
      call(other, 'set_release_environment', { release: '2026.9.3', environment: 'production' }),
      /No release "2026.9.3"/
    );
    // Its own release, with a key from this app's board in the commits, links nothing.
    const theirs = await call(other, 'create_release', { label: '2026.9.3', tasks: [] });
    assert.deepEqual(theirs.linked, []);
    assert.deepEqual(theirs.not_found, []);
    // And a commit range full of this app's keys is a range with none of theirs,
    // which is refused rather than opened empty: RL- is not one of their prefixes.
    await assert.rejects(
      call(other, 'create_release', { label: '2026.9.6', commits: COMMITS }),
      /None of those commits names a task/
    );
  });

  test('a label that happens to look like an id is still a label', async () => {
    // Release labels are free text, so "is this 12 characters of base32?" is a
    // question about the label rather than about what the caller meant.
    const label = '2026092712AB';
    await ask('create_release', { label });
    const [found] = (await ask('list_releases', { release: label })).releases;
    assert.equal(found.label, label);
    const stamped = await ask('set_release_environment', { release: label, environment: 'staging' });
    assert.equal(stamped.release, label);
  });

  // Last, because it makes RL-1 mean two tasks: every lookup by that key after
  // this one is ambiguous, which is the point.
  test('a key that means two tasks is reported as that, not as a task that does not exist', async () => {
    const side = await repo.ensureBoard({ slug: 'side', name: 'Side board', keyPrefix: 'RL' });
    await repo.createTask({ boardId: side.board_id, title: 'Another board, same prefix', status: 'todo' });

    const clash = await ask('create_release', { label: '2026.11.1', commits: 'c0ffee1 RL-1 which one?' });
    assert.deepEqual(clash.linked, []);
    assert.deepEqual(clash.not_found, [], 'not found would send the agent looking for a task that is right there');
    assert.deepEqual(clash.ambiguous, ['RL-1'], 'answerable: pass the id, or say which board');
  });

  // ------------------------------------------------------------ the board ----
  // Everything above is the agent's half. The badge itself only exists in the
  // scaffolded C#, and the two derive it separately - the same rows, the same
  // ordering, written twice - so it is worth seeing the rendered page say it.
  describe('the badge on the board', { skip: SDK ? false : 'set TROUT_TEST_DOTNET=1 to run (this one builds and runs a host app)' }, () => {
    let dir;
    let host;
    let origin;
    const log = [];

    const get = async (path) => {
      const res = await fetch(new URL(path, origin), { redirect: 'manual' });
      assert.equal(res.status, 200, `${path} answered ${res.status}`);
      return res.text();
    };

    /** The one card for a task, so a badge is checked against the card it is on. */
    const cardFor = (html, key) => {
      const card = new RegExp(`<a class="t-card" href="[^"]*/tasks/${key}"[\\s\\S]*?</a>`).exec(html);
      assert.ok(card, `no card for ${key} on the board`);
      return card[0];
    };

    const badgeIn = (fragment) => /<span class="t-dep"[^>]*>([^<]+)</.exec(fragment)?.[1] ?? null;

    before(async () => {
      dir = await mkdtemp(join(tmpdir(), 'trout-release-'));
      const run = (cmd, args) => execFileSync(cmd, args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      run('dotnet', ['new', 'web', '-f', 'net8.0', '-n', 'ReleaseHost', '-o', '.']);
      run('dotnet', ['add', 'package', 'Microsoft.Data.SqlClient', '--version', '6.0.1']);
      await scaffold({ projectDir: dir, pluginVersion: PLUGIN_VERSION, schemaVersion: EXPECTED_SCHEMA_VERSION });
      await writeFile(join(dir, 'Program.cs'), PROGRAM);

      const port = await freePort();
      origin = `http://127.0.0.1:${port}`;
      host = spawn('dotnet', ['run', '--no-launch-profile', '--urls', origin], {
        cwd: dir,
        env: {
          ...process.env,
          ASPNETCORE_ENVIRONMENT: 'Development',
          ConnectionStrings__TroutDb: withDb(BASE, DB),
          Trout__AppSlug: 'releasehost',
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
      if (dir) await rmdir(dir, { recursive: true, force: true, maxRetries: 3 });
    });

    test('every linked card carries the furthest environment it reached, and nothing else does', async () => {
      const html = await get('/trout/default');
      assert.equal(badgeIn(cardFor(html, 'RL-1')), `Production, ${day(TO_PRODUCTION)}`);
      assert.equal(badgeIn(cardFor(html, 'RL-2')), `Production, ${day(TO_PRODUCTION)}`);
      assert.equal(badgeIn(cardFor(html, 'RL-4')), `Staging, ${day(HOTFIX_STAGING)}`,
        'a release that only reached staging says staging, not the rolled-back production');
      assert.equal(badgeIn(cardFor(html, 'RL-3')), null, 'nothing has shipped it, so there is nothing to say');
    });

    test('the task page traces the badge back to the release that earned it', async () => {
      const html = await get('/trout/default/tasks/RL-1');
      assert.equal(badgeIn(html), `Production, ${day(TO_PRODUCTION)}`);
      assert.match(html, /<dt>Deployment<\/dt>/);

      // Both releases it is in, newest first, each saying where it got to.
      assert.match(html, /<h2>Releases<\/h2>/);
      const releases = [...html.matchAll(/<span class="t-key">(2026\.\d+\.\d+)<\/span>/g)].map((m) => m[1]);
      assert.deepEqual(releases, ['2026.10.1', '2026.9.3']);
      assert.match(html, new RegExp(`Staging, ${day(TO_STAGING)}`), 'where it has been as well as where it is');

      // And the history reads as what happened, not as field names.
      assert.match(html, /put this in release 2026\.9\.3/);
      assert.match(html, /shipped this to Production/);

      // A rollback is history too, and history that only recorded arrivals would
      // leave the board saying this shipped to production and never explain why
      // the badge no longer says so.
      const undone = await get('/trout/default/tasks/RL-4');
      assert.match(undone, /shipped this to Production/);
      assert.match(undone, /took this back out of Production/);
      assert.equal(badgeIn(undone), `Staging, ${day(HOTFIX_STAGING)}`, 'and the badge says where the work is');

      const untouched = await get('/trout/default/tasks/RL-3');
      assert.doesNotMatch(untouched, /<h2>Releases<\/h2>/);
      assert.doesNotMatch(untouched, /<dt>Deployment<\/dt>/);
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
