// Attachments, end to end: a real SQL Server and a real ASP.NET host.
//
// Attachments are the first thing the board does that the plugin cannot check
// from the database alone - the cap, the allowlist, the headers a download
// carries and the one hard DELETE in the whole schema all live in the scaffolded
// C#. So this suite scaffolds a throwaway web project, signs every request in
// through a stub authentication scheme, and drives the endpoints over HTTP:
// upload, download, size rejection, a type outside the allowlist, and a removal
// that must leave the metadata row soft-deleted and the content row gone.
//
// It also reads the same actions back through trout-mcp, because an attachment
// the agent cannot see at triage may as well not have happened.
//
// Needs both TROUT_TEST_CONNECTION (a SQL Server) and TROUT_TEST_DOTNET=1 (the
// .NET SDK, plus a package restore and a build).

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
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
import { resolveTables, grantStatements, checkGrants } from '../lib/grants.mjs';
import { createServer as createMcpServer } from '../mcp/src/server.mjs';
import { Session } from '../mcp/src/session.mjs';

const BASE = process.env.TROUT_TEST_CONNECTION;
const SDK = process.env.TROUT_TEST_DOTNET;
const skip = !BASE ? 'set TROUT_TEST_CONNECTION to run'
  : !SDK ? 'set TROUT_TEST_DOTNET=1 to run (this one builds and runs a host app)'
    : false;

const DB = `trout_attach_${newId().toLowerCase()}`;
const CAP = 64 * 1024;            // small, so "over the cap" is a fast test
const withDb = (cs, db) => cs.replace(/(Database|Initial Catalog)\s*=\s*[^;]*/i, `Database=${db}`);
const withLogin = (cs, user, password) => cs
  .replace(/(User\s*Id|UID|User)\s*=\s*[^;]*/i, `User Id=${user}`)
  .replace(/(Password|PWD)\s*=\s*[^;]*/i, `Password=${password}`);

/**
 * Configuration the way a deployed app gets it: environment variables, and the
 * connection string never written to a file. The connection string is the
 * argument because the point of the second host is that it signs in as somebody
 * with fewer rights.
 */
const hostEnv = (connectionString) => ({
  ...process.env,
  ASPNETCORE_ENVIRONMENT: 'Development',
  ConnectionStrings__TroutDb: connectionString,
  Trout__AppSlug: 'attachhost',
  Trout__BoardSlug: 'default',
  Trout__DeploymentLabel: 'test-runner',
  Trout__PollSeconds: '0',
  Trout__Claims__ExternalId: 'oid',
  Trout__Claims__DisplayName: 'name',
  Trout__Claims__Role: 'roles',
  Trout__Attachments__MaxBytes: String(CAP),
});

// Two people: the one who attaches, and someone else who did not.
const DANA = { oid: '00000000-0000-0000-0000-00000000da7a', name: 'Dana Reviewer' };
const SAM = { oid: '00000000-0000-0000-0000-0000000005a4', name: 'Sam Stakeholder' };

/** The Program.cs of the throwaway host: trout, mounted behind a stub sign-in. */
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

// Every request arrives signed in as whoever the headers say, so the suite can be
// two different people without an identity provider.
public sealed class TestAuth : AuthenticationHandler<AuthenticationSchemeOptions>
{
    public TestAuth(IOptionsMonitor<AuthenticationSchemeOptions> o, ILoggerFactory l, UrlEncoder e) : base(o, l, e)
    {
    }

    protected override Task<AuthenticateResult> HandleAuthenticateAsync()
    {
        var oid = Request.Headers["X-Test-Oid"].ToString();
        if (oid.Length == 0) oid = "${DANA.oid}";
        var name = Request.Headers["X-Test-Name"].ToString();
        if (name.Length == 0) name = "${DANA.name}";
        var claims = new List<Claim> { new Claim("oid", oid), new Claim("name", name) };
        if (Request.Headers["X-Test-Approver"].ToString() == "1") claims.Add(new Claim("roles", "Trout.Approver"));
        var identity = new ClaimsIdentity(claims, "Test");
        return Task.FromResult(AuthenticateResult.Success(
            new AuthenticationTicket(new ClaimsPrincipal(identity), "Test")));
    }
}
`;

describe('attachments, through a real host app', { skip }, () => {
  let conn;
  let repo;
  let board;
  let task;
  let dir;
  let host;          // the dotnet process
  let origin;
  let agent;         // trout-mcp on the same app
  let mcpSession;
  const log = [];

  /** A cookie jar just big enough for the antiforgery pair. */
  const jar = new Map();

  /**
   * `at` is which host: the suite runs a second one later, as a login without the
   * DELETE grant, and the two must not share a cookie jar.
   */
  async function fetchAs(who, path, init = {}, at = null) {
    const host = at ?? { origin, jar };
    const headers = {
      'X-Test-Oid': who.oid,
      'X-Test-Name': who.name,
      ...(who.approver ? { 'X-Test-Approver': '1' } : {}),
      ...(host.jar.size ? { cookie: [...host.jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
      ...(init.headers ?? {}),
    };
    const res = await fetch(new URL(path, host.origin), { ...init, headers, redirect: 'manual' });
    for (const raw of res.headers.getSetCookie()) {
      const [pair] = raw.split(';');
      const eq = pair.indexOf('=');
      host.jar.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    return res;
  }

  /** The task page, plus the antiforgery field it issued. */
  async function openTask(who = DANA, at = null) {
    const res = await fetchAs(who, `/trout/default/tasks/${task.task_key}`, {}, at);
    assert.equal(res.status, 200);
    const html = await res.text();
    const field = /<input type="hidden" name="([^"]+)" value="([^"]+)"/.exec(html);
    assert.ok(field, 'the page issues an antiforgery field');
    return { html, token: { name: field[1], value: field[2] } };
  }

  /** A multipart body with the antiforgery field and one file. */
  function multipart(token, { filename, type, bytes }) {
    const boundary = `----trout${newId()}`;
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${token.name}"\r\n\r\n${token.value}\r\n`
      + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\n`
      + `Content-Type: ${type}\r\n\r\n`
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
    return {
      body: Buffer.concat([head, bytes, tail]),
      contentType: `multipart/form-data; boundary=${boundary}`,
    };
  }

  /** Upload a file as somebody, and return the notice code the board answered with. */
  async function upload(who, file, at = null) {
    const { token } = await openTask(who, at);
    const { body, contentType } = multipart(token, file);
    const res = await fetchAs(who, `/trout/tasks/${task.task_key}/attachments`, {
      method: 'POST', headers: { 'content-type': contentType }, body,
    }, at);
    return { status: res.status, notice: noticeOf(res) };
  }

  /** A form post carrying the antiforgery field and nothing else. */
  const post = (who, path, token, at = null) => fetchAs(who, path, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ [token.name]: token.value }),
  }, at);

  const noticeOf = (res) => new URL(res.headers.get('location'), origin).searchParams.get('n');

  const rows = (sql) => conn.query(sql, { appId: repo.appId, taskId: task.task_id });

  const call = async (name, args = {}) => {
    const res = await agent.callTool({ name, arguments: args });
    const text = res.content[0].text;
    if (res.isError) throw new Error(`${name}: ${text}`);
    return JSON.parse(text);
  };

  before(async () => {
    // ---- the database, the app, one task to attach things to
    const admin = await sqlserver.connect(withDb(BASE, 'master'));
    await admin.batch(`CREATE DATABASE [${DB}]`);
    await admin.close();

    conn = await sqlserver.connect(withDb(BASE, DB));
    await conn.acquireLock(LOCK_NAME);
    await bootstrap(conn, 'sqlserver');
    await applyPending(conn, 'sqlserver');
    await conn.releaseLock(LOCK_NAME);

    repo = new TroutRepository(conn);
    await repo.upsertApp({ slug: 'attachhost', name: 'Attach Host' });
    board = await repo.ensureBoard({ slug: 'default', name: 'Attach Host', keyPrefix: 'AH' });
    task = await repo.createTask({ boardId: board.board_id, title: 'The export is missing a column' });

    mcpSession = new Session({
      dialect: 'sqlserver',
      connectionString: withDb(BASE, DB),
      appSlug: 'attachhost',
      boardSlug: 'default',
      deploymentLabel: 'test-runner',
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    agent = new Client({ name: 'attachments-test', version: '0.0.0' });
    await Promise.all([createMcpServer(mcpSession).connect(a), agent.connect(b)]);

    // ---- a throwaway web project with the scaffold in it
    dir = await mkdtemp(join(tmpdir(), 'trout-attach-'));
    const run = (cmd, args) => execFileSync(cmd, args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    run('dotnet', ['new', 'web', '-f', 'net8.0', '-n', 'AttachHost', '-o', '.']);
    run('dotnet', ['add', 'package', 'Microsoft.Data.SqlClient', '--version', '6.0.1']);
    await scaffold({ projectDir: dir, pluginVersion: PLUGIN_VERSION, schemaVersion: EXPECTED_SCHEMA_VERSION });
    await writeFile(join(dir, 'Program.cs'), PROGRAM);

    // ---- run it. Configuration comes in as environment variables, the way a
    // deployed app gets it; the connection string is never written to a file.
    const port = await freePort();
    origin = `http://127.0.0.1:${port}`;
    host = spawn('dotnet', ['run', '--no-launch-profile', '--urls', origin], {
      cwd: dir,
      env: hostEnv(withDb(BASE, DB)),
    });
    host.stdout.on('data', (d) => log.push(String(d)));
    host.stderr.on('data', (d) => log.push(String(d)));
    await waitForBoard(origin, host, log);
  });

  after(async () => {
    if (host && host.exitCode === null) host.kill();
    await agent?.close().catch(() => {});
    await mcpSession?.close().catch(() => {});
    if (conn) await conn.close();
    if (BASE) {
      const admin = await sqlserver.connect(withDb(BASE, 'master'));
      await admin.batch(`ALTER DATABASE [${DB}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${DB}];`);
      await admin.close();
    }
    if (dir) await rmdir(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  test('a file uploads, and comes back byte for byte as an attachment', async () => {
    const bytes = Buffer.from('89504e470d0a1a0a', 'hex'); // a PNG signature is enough
    const { status, notice } = await upload(DANA, { filename: 'export.png', type: 'image/png', bytes });
    assert.equal(status, 303, 'a refresh must not repeat an upload');
    assert.equal(notice, 'attached');

    const { html } = await openTask();
    assert.match(html, /export\.png/);
    const href = /href="([^"]*\/trout\/attachments\/[^"]+)"/.exec(html);
    assert.ok(href, 'the page links the file');

    const file = await fetchAs(DANA, href[1]);
    assert.equal(file.status, 200);
    assert.equal(file.headers.get('x-content-type-options'), 'nosniff');
    assert.match(file.headers.get('content-disposition'), /^attachment; filename="export\.png"/);
    assert.equal(file.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes);

    const stored = await rows(
      'SELECT filename, content_type, size_bytes, storage_kind, deleted_at FROM trout_attachments '
      + 'WHERE app_id = @appId AND task_id = @taskId'
    );
    assert.equal(stored.length, 1);
    assert.equal(Number(stored[0].size_bytes), bytes.length);
    assert.equal(stored[0].storage_kind, 'db');
    assert.equal(stored[0].deleted_at, null);
  });

  test('the agent sees the attachment, and the upload in the triage feed', async () => {
    const seen = await call('get_task', { key: task.task_key });
    assert.equal(seen.attachments.length, 1);
    assert.equal(seen.attachments[0].filename, 'export.png');
    assert.ok(!('content' in seen.attachments[0]), 'metadata only: listing must never drag bytes');

    const feed = await call('list_changes', { since: '2000-01-01T00:00:00Z' });
    const changes = feed.tasks[0].changes.filter((c) => c.field === 'attachment');
    assert.deepEqual(changes.map((c) => c.new_value), ['export.png']);
    assert.equal(changes[0].actor, DANA.name, 'a human attached it, and the feed says who');
  });

  test('a file over the cap is refused, and nothing is stored', async () => {
    const { notice } = await upload(DANA, {
      filename: 'huge.png', type: 'image/png', bytes: Buffer.alloc(CAP + 4096, 7),
    });
    assert.equal(notice, 'too-big');
    const stored = await rows('SELECT attachment_id FROM trout_attachments WHERE app_id = @appId AND task_id = @taskId');
    assert.equal(stored.length, 1, 'still only the one file from the first test');
    const orphans = await conn.query('SELECT attachment_id FROM trout_attachment_content', {});
    assert.equal(orphans.length, 1, 'and no bytes left behind by the refusal');
  });

  test('a type outside the allowlist is refused', async () => {
    const { notice } = await upload(DANA, {
      filename: 'note.html', type: 'text/html', bytes: Buffer.from('<script>alert(1)</script>'),
    });
    assert.equal(notice, 'wrong-type');
  });

  test('only the person who attached a file, or a privileged person, may remove it', async () => {
    const { html, token } = await openTask(SAM);
    assert.doesNotMatch(html, /Remove</, 'somebody else is not offered the button');
    const id = /\/trout\/attachments\/([A-Z0-9]{12})/.exec(html)[1];

    const body = new URLSearchParams({ [token.name]: token.value });
    const refused = await fetchAs(SAM, `/trout/attachments/${id}/delete`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body,
    });
    assert.equal(noticeOf(refused), 'not-yours');
    const still = await conn.query('SELECT attachment_id FROM trout_attachment_content', {});
    assert.equal(still.length, 1);
  });

  test('removing a file soft-deletes the row and hard-deletes the bytes', async () => {
    const { html, token } = await openTask();
    const id = /\/trout\/attachments\/([A-Z0-9]{12})/.exec(html)[1];

    const body = new URLSearchParams({ [token.name]: token.value });
    const gone = await fetchAs(DANA, `/trout/attachments/${id}/delete`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body,
    });
    assert.equal(gone.status, 303);
    assert.equal(noticeOf(gone), 'detached');

    const meta = await rows('SELECT deleted_at FROM trout_attachments WHERE app_id = @appId AND task_id = @taskId');
    assert.equal(meta.length, 1);
    assert.ok(meta[0].deleted_at, 'the metadata row is soft-deleted, so the history still reads');
    const bytes = await conn.query('SELECT attachment_id FROM trout_attachment_content', {});
    assert.equal(bytes.length, 0, 'the bytes are gone: the one hard delete in the schema');

    // Downloading it now is a 404, not a 500 and not the bytes.
    const after = await fetchAs(DANA, `/trout/attachments/${id}`);
    assert.equal(after.status, 404);

    const seen = await call('get_task', { key: task.task_key });
    assert.equal(seen.attachments.length, 0);
    const feed = await call('list_changes', { since: '2000-01-01T00:00:00Z' });
    const removal = feed.tasks[0].changes.filter((c) => c.field === 'attachment').at(-1);
    assert.equal(removal.old_value, 'export.png');
    assert.equal(removal.new_value, null, 'removed, and the event says which file');
  });
  test('a privileged person may remove somebody else\'s file', async () => {
    const posted = await upload(DANA, {
      filename: 'second.txt', type: 'text/plain', bytes: Buffer.from('a log line\n'),
    });
    assert.equal(posted.notice, 'attached');

    const approver = { ...SAM, approver: true };
    const { html, token } = await openTask(approver);
    assert.match(html, /Remove</, 'an approver is offered the button on a file they did not attach');
    const id = /\/trout\/attachments\/([A-Z0-9]{12})/.exec(html)[1];

    const gone = await fetchAs(approver, `/trout/attachments/${id}/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ [token.name]: token.value }),
    });
    assert.equal(noticeOf(gone), 'detached');
    const bytes = await conn.query('SELECT attachment_id FROM trout_attachment_content', {});
    assert.equal(bytes.length, 0);
  });

  // The case every host hits first, because the login was made before the
  // attachment grant existed: everything works except removing a file.
  // A second host, same scaffold, same database, signed in as a login granted
  // exactly what lib/grants.mjs says an agent needs and not one permission more.
  describe('a login without DELETE on trout_attachment_content', () => {
    const LOGIN = `trout_nodelete_${newId().toLowerCase()}`;
    const PASSWORD = 'Tr0ut-no-delete-#2026';
    let host2;
    let at;
    const log2 = [];

    before(async () => {
      const admin = await sqlserver.connect(withDb(BASE, 'master'));
      await admin.batch(`CREATE LOGIN [${LOGIN}] WITH PASSWORD = '${PASSWORD}'`);
      await admin.close();
      await conn.batch(`CREATE USER [${LOGIN}] FOR LOGIN [${LOGIN}]`);
      // Granted from the same module /trout:grants uses, so this is the real
      // grant set and not a test's idea of one.
      const tables = await resolveTables('sqlserver', conn);
      for (const sql of grantStatements({ dialect: 'sqlserver', login: LOGIN, kind: 'agent', tables })) {
        await conn.exec(sql);
      }

      const port = await freePort();
      at = { origin: `http://127.0.0.1:${port}`, jar: new Map() };
      host2 = spawn('dotnet', ['run', '--no-build', '--no-launch-profile', '--urls', at.origin], {
        cwd: dir,
        env: hostEnv(withLogin(withDb(BASE, DB), LOGIN, PASSWORD)),
      });
      host2.stdout.on('data', (d) => log2.push(String(d)));
      host2.stderr.on('data', (d) => log2.push(String(d)));
      await waitForBoard(at.origin, host2, log2);
    });

    after(async () => {
      if (host2 && host2.exitCode === null) {
        const ended = new Promise((r) => host2.once('exit', r));
        host2.kill();
        await ended;
      }
      // The login outlives the database, so it is cleaned up by hand. Its last
      // connection may take a moment to go, which is what the retries are for.
      for (let i = 0; i < 10; i++) {
        const admin = await sqlserver.connect(withDb(BASE, 'master'));
        const dropped = await admin.batch(`DROP LOGIN [${LOGIN}]`).then(() => true, () => false);
        await admin.close();
        if (dropped) return;
        await new Promise((r) => setTimeout(r, 300));
      }
    });

    test('the grants check names the missing DELETE before anybody clicks Remove', async () => {
      const c = await sqlserver.connect(withLogin(withDb(BASE, DB), LOGIN, PASSWORD));
      try {
        const tables = await resolveTables('sqlserver', c);
        const base = await checkGrants(c, { dialect: 'sqlserver', tables, kind: 'agent' });
        assert.deepEqual(base.missing, [], 'everything short of the delete grant is in place');
        assert.match(base.login, new RegExp(LOGIN, 'i'), 'the report names the login, not "you"');
        assert.equal(base.attachmentDelete, false, 'the one grant it has not got');
      } finally {
        await c.close();
      }
    });

    test('the board runs, takes uploads, and refuses only the removal', async () => {
      const bytes = Buffer.from('a line this login may store but not delete\n');
      const posted = await upload(DANA, { filename: 'keep.txt', type: 'text/plain', bytes }, at);
      assert.equal(posted.notice, 'attached', 'a missing DELETE stops nothing on the way in');

      const { html, token } = await openTask(DANA, at);
      const id = /\/trout\/attachments\/([A-Z0-9]{12})/.exec(html)[1];
      const refused = await post(DANA, `/trout/attachments/${id}/delete`, token, at);
      assert.equal(refused.status, 303, 'a missing grant is a notice, not a 500');
      assert.equal(noticeOf(refused), 'no-grant');

      // Nothing half-done: a soft-deleted row whose bytes are still there would be
      // an attachment nobody can see and nobody can remove.
      const meta = await rows(
        'SELECT filename, deleted_at FROM trout_attachments WHERE app_id = @appId AND task_id = @taskId'
      );
      const kept = meta.find((m) => m.filename === 'keep.txt');
      assert.equal(kept.deleted_at, null, 'the metadata row is untouched');
      const stored = await conn.query('SELECT attachment_id FROM trout_attachment_content', {});
      assert.equal(stored.length, 1, 'and the bytes are still there');

      const file = await fetchAs(DANA, `/trout/attachments/${id}`, {}, at);
      assert.equal(file.status, 200);
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes);

      // The person who can fix it is reading the app's log, so the log says what to run.
      await waitFor(() => log2.join('').includes('GRANT DELETE ON trout_attachment_content'),
        () => `the log never named the grant:\n${log2.join('')}`);
    });
  });
});

/** Poll until something becomes true, because a log line is written just after the response. */
async function waitFor(ok, failure, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (ok()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(failure());
}

/** A port nothing is listening on. Asked for and given up again, which is as good as it gets. */
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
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
