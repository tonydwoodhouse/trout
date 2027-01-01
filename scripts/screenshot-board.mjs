#!/usr/bin/env node
// The board screenshots on the landing page, captured from a real host rather
// than drawn: a mock-up of a board would be a promise, and this is the 1.0 board
// as it is.
//
//   node scripts/screenshot-board.mjs [--width 1740]
//
// Both pages are captured at the viewport, 900px high. The default width is the
// narrowest that shows the six working columns, Backlog to Done (272px each,
// 12px apart, plus the page's padding), so Done and its production badges are in
// the picture; the script fails rather than write a board with Done cut off.
// Cancelled, the seventh column, is left wholly past the edge rather than
// showing a sliver (about 2040px shows it). The task page shows its top: key, title, actions, fields and the
// start of the description.
//
// Needs Docker (for the test SQL Server in docker-compose.yml) and the .NET 8
// SDK, like the TROUT_TEST_DOTNET integration suites, and it builds its host the
// same way they do: a throwaway net8.0 web project in a temp directory, the
// scaffolded runtime, and a stub sign-in. It creates its own database on the
// test server, seeds three apps (Stock, Sales and Portal), captures Stock's board
// and one task page in light and dark into site/img/, and drops the database and
// the project again at the end, failed or not.
//
// It only ever talks to the test server: TROUT_TEST_CONNECTION if it is set,
// otherwise the trout-sql container on localhost,14330. It never touches another
// database on that server.

import { spawn, execFileSync } from 'node:child_process';
import { createServer as createSocketServer } from 'node:net';
import { mkdtemp, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

import * as sqlserver from '../lib/dialects/sqlserver.mjs';
import { bootstrap, applyPending, LOCK_NAME } from '../lib/migrate.mjs';
import { TroutRepository } from '../lib/repo.mjs';
import { newId } from '../lib/ids.mjs';
import { scaffold } from '../lib/scaffold.mjs';
import { EXPECTED_SCHEMA_VERSION, PLUGIN_VERSION } from '../lib/version.mjs';
import { STOCK, OTHER_APPS, PEOPLE, SIGNED_IN } from './screenshot/seed-data.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'site', 'img');
const BASE = process.env.TROUT_TEST_CONNECTION
  || 'Server=localhost,14330;Database=master;User ID=sa;Password=Trout_Dev_2026!;Encrypt=true;TrustServerCertificate=true';
const DB = `trout_shots_${newId().toLowerCase()}`;
const withDb = (cs, db) => {
  const database = /(^|;)\s*(?:Database|Initial\s*Catalog)\s*=\s*[^;]*/gi;
  return database.test(cs)
    ? cs.replace(database, (_, prefix) => `${prefix}Database=${db}`)
    : `${cs.replace(/;?$/, ';')}Database=${db}`;
};
const widthArg = process.argv.indexOf('--width');
const WIDTH = widthArg > 0 ? Number(process.argv[widthArg + 1]) : 1740;
if (!Number.isInteger(WIDTH) || WIDTH < 800) throw new Error('--width takes a whole number of pixels, 800 or more.');
const MAX_BYTES = 600 * 1024;
const DAY = 864e5;

// The signed-in person, as the stub sign-in presents them. An approver, so the
// board shows the buttons a privileged person sees.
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
        var claims = new List<Claim>
        {
            new Claim("oid", "${SIGNED_IN.externalId}"),
            new Claim("name", "${SIGNED_IN.name}"),
            new Claim("roles", "Trout.Approver"),
        };
        var identity = new ClaimsIdentity(claims, "Test");
        return Task.FromResult(AuthenticateResult.Success(
            new AuthenticationTicket(new ClaimsPrincipal(identity), "Test")));
    }
}
`;

let dir = null;
let host = null;
let browser = null;
let created = false;

async function main() {
  ensureSqlServer();

  const admin = await sqlserver.connect(withDb(BASE, 'master'));
  try {
    await admin.batch(`CREATE DATABASE [${DB}]`);
    created = true;
  } finally {
    await admin.close();
  }
  console.log(`database  ${DB}`);

  const conn = await sqlserver.connect(withDb(BASE, DB));
  let featured;
  try {
    await conn.acquireLock(LOCK_NAME);
    await bootstrap(conn, 'sqlserver');
    await applyPending(conn, 'sqlserver');
    await conn.releaseLock(LOCK_NAME);
    featured = await seed(conn);
  } finally {
    await conn.close();
  }

  const origin = await startHost();
  await capture(origin, featured);
}

/** Start trout-sql from docker-compose.yml if it is not running, and wait for it to be healthy. */
function ensureSqlServer() {
  if (process.env.TROUT_TEST_CONNECTION) return;
  const health = () => {
    try {
      return execFileSync('docker', ['inspect', '-f', '{{.State.Health.Status}}', 'trout-sql'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      return 'missing';
    }
  };
  if (health() === 'healthy') return;
  console.log('starting trout-sql with docker compose');
  execFileSync('docker', ['compose', 'up', '-d'], { cwd: ROOT, stdio: 'inherit' });
  const deadline = Date.now() + 120_000;
  while (health() !== 'healthy') {
    if (Date.now() > deadline) throw new Error('trout-sql did not become healthy within two minutes.');
    execFileSync('sleep', ['2']);
  }
}

/**
 * Seed the three apps. Everything happens through the repository, as the agent
 * and the board would write it, and each step is then moved back to the day it
 * is meant to have happened, so the board has a history rather than one minute
 * of activity.
 */
async function seed(conn) {
  const now = Date.now();
  // Rows written since the mark are moved to `daysAgo`. Every write here goes
  // through step(), so nothing newer than the mark belongs to an earlier step.
  const step = async (daysAgo, fn) => {
    const mark = new Date(Date.now() - 1000);
    const result = await fn();
    const at = new Date(now - daysAgo * DAY);
    const p = { mark, at };
    await conn.exec('UPDATE trout_task_events SET occurred_at = @at WHERE occurred_at >= @mark', p);
    await conn.exec('UPDATE trout_comments SET created_at = @at, updated_at = @at WHERE created_at >= @mark', p);
    await conn.exec('UPDATE trout_tasks SET updated_at = @at WHERE updated_at >= @mark', p);
    await conn.exec('UPDATE trout_tasks SET started_at = @at WHERE started_at >= @mark', p);
    await conn.exec('UPDATE trout_tasks SET completed_at = @at WHERE completed_at >= @mark', p);
    return result;
  };

  // Sales and Portal share the database, as other apps do: they are not on
  // Stock's board, but they are what makes it one app among several.
  for (const app of OTHER_APPS) {
    const repo = new TroutRepository(conn);
    await repo.upsertApp({ slug: app.slug, name: app.name });
    const board = await repo.ensureBoard({ slug: 'product', name: 'Product board', keyPrefix: app.prefix });
    for (const [title, status, priority, daysAgo] of app.tasks) {
      await step(daysAgo, () => repo.createTask({
        boardId: board.board_id, title, status, priority, createdAt: new Date(now - daysAgo * DAY),
      }));
    }
    console.log(`seeded    ${app.name} (${app.prefix}): ${app.tasks.length} tasks`);
  }

  const repo = new TroutRepository(conn);
  const app = await repo.upsertApp({ slug: STOCK.slug, name: STOCK.name });
  const board = await repo.ensureBoard({ slug: STOCK.boardSlug, name: STOCK.boardName, keyPrefix: STOCK.prefix });

  // The people, as the host app would have upserted them when they first opened
  // the board. The signed-in one matches the stub sign-in's claims.
  const people = {};
  for (const person of PEOPLE) {
    const id = newId();
    await conn.exec(
      'INSERT INTO trout_principals (principal_id, app_id, auth_scheme, external_id, display_name, '
      + 'email, created_at, updated_at, last_seen_at) '
      + "VALUES (@id, @app, 'entra', @ext, @name, @email, @at, @at, @at)",
      {
        id, app: app.app_id, ext: person.externalId, name: person.name,
        email: `${person.name.toLowerCase()}@example.com`, at: new Date(now - 60 * DAY),
      }
    );
    people[person.name] = id;
  }

  const keys = {};
  let order = 0;
  for (const t of STOCK.tasks) {
    const reporter = t.reporter ? people[t.reporter] : null;
    // Filed by a person into the inbox, then triaged by the agent into the
    // column it sits in; or filed by the agent straight into its column.
    const task = await step(t.daysAgo, () => repo.createTask({
      boardId: board.board_id,
      title: t.title,
      description: t.description ?? null,
      // Work with steps starts in todo and is moved along by them.
      status: reporter ? 'needs_triage' : t.steps?.some((s) => s.move) ? 'todo' : t.status,
      priority: reporter ? 'none' : t.priority,
      labels: reporter ? [] : t.labels ?? [],
      reporterId: reporter,
      actorType: reporter ? 'human' : 'agent',
      actorPrincipalId: reporter,
      createdAt: new Date(now - t.daysAgo * DAY),
      sortOrder: (order += 1000),
    }));
    keys[t.title] = task.task_key;
    for (const s of t.steps ?? []) {
      await step(s.daysAgo, async () => {
        const who = s.by ? { actorType: 'human', actorPrincipalId: people[s.by] } : { actorType: 'agent' };
        if (s.triage) {
          await repo.updateTask(task.task_key, {
            priority: t.priority, addLabels: t.labels ?? [],
            assigneeId: t.assignee ? people[t.assignee] : undefined,
          }, who);
          await repo.moveTask(task.task_key, { status: s.triage }, who);
        }
        if (s.move) await repo.moveTask(task.task_key, { status: s.move }, who);
        if (s.comment) {
          await repo.addComment(task.task_key, s.comment, {
            actorType: who.actorType, authorPrincipalId: who.actorPrincipalId ?? null,
          });
        }
      });
    }
    if (!reporter && t.assignee) {
      await step(t.daysAgo, () => repo.updateTask(task.task_key, { assigneeId: people[t.assignee] }));
    }
  }

  for (const [from, type, to, daysAgo] of STOCK.links) {
    await step(daysAgo, () => repo.linkTasks(keys[from], keys[to], type));
  }

  for (const r of STOCK.releases) {
    await step(r.daysAgo, () => repo.createRelease({
      label: r.label, notes: r.notes, tasks: r.tasks.map((title) => keys[title]),
    }));
    for (const [environment, daysAgo] of r.environments) {
      await step(daysAgo, () => repo.setReleaseEnvironment(r.label, {
        environment, deployedAt: new Date(now - daysAgo * DAY), pipeline: ['staging', 'production'],
      }));
    }
  }

  console.log(`seeded    ${STOCK.name} (${STOCK.prefix}): ${STOCK.tasks.length} tasks, `
    + `${STOCK.links.length} links, ${STOCK.releases.length} releases`);
  return keys[STOCK.featured];
}

/** Scaffold and run the throwaway host; resolve with its origin once it serves the board. */
async function startHost() {
  dir = await mkdtemp(join(tmpdir(), 'trout-shots-'));
  const run = (cmd, args) => execFileSync(cmd, args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  console.log(`host      ${dir}`);
  run('dotnet', ['new', 'web', '-f', 'net8.0', '-n', 'ShotsHost', '-o', '.']);
  run('dotnet', ['add', 'package', 'Microsoft.Data.SqlClient', '--version', '6.0.1']);
  await scaffold({ projectDir: dir, pluginVersion: PLUGIN_VERSION, schemaVersion: EXPECTED_SCHEMA_VERSION });
  await writeFile(join(dir, 'Program.cs'), PROGRAM);

  const origin = `http://127.0.0.1:${await freePort()}`;
  const log = [];
  host = spawn('dotnet', ['run', '--no-launch-profile', '--urls', origin], {
    cwd: dir,
    env: {
      ...process.env,
      ASPNETCORE_ENVIRONMENT: 'Development',
      ConnectionStrings__TroutDb: withDb(BASE, DB),
      Trout__AppSlug: STOCK.slug,
      Trout__BoardSlug: STOCK.boardSlug,
      Trout__DeploymentLabel: 'screenshots',
      Trout__PollSeconds: '0',
      Trout__Claims__ExternalId: 'oid',
      Trout__Claims__DisplayName: 'name',
      Trout__Claims__Role: 'roles',
    },
  });
  host.stdout.on('data', (d) => log.push(String(d)));
  host.stderr.on('data', (d) => log.push(String(d)));
  await waitForBoard(origin, `/trout/${STOCK.boardSlug}`, log);
  return origin;
}

/** Board and task page, light and dark, at WIDTH × 900 and twice the pixels. */
async function capture(origin, featuredKey) {
  browser = await chromium.launch();
  const pages = [
    ['board', `/trout/${STOCK.boardSlug}`],
    ['task', `/trout/${STOCK.boardSlug}/tasks/${featuredKey}`],
  ];
  for (const scheme of ['light', 'dark']) {
    for (const [name, path] of pages) {
      const file = join(OUT, `${name}-${scheme}.png`);
      // Twice the pixels unless that is over the size budget; then a little less.
      for (const scale of [2, 1.75, 1.5]) {
        const context = await browser.newContext({
          viewport: { width: WIDTH, height: 900 }, deviceScaleFactor: scale, colorScheme: scheme,
        });
        const page = await context.newPage();
        const res = await page.goto(new URL(path, origin).href, { waitUntil: 'networkidle' });
        if (!res.ok()) throw new Error(`${path} answered ${res.status()}`);
        if (name === 'board') {
          const [short, sliver] = await page.evaluate(() => {
            const board = document.querySelector('.t-board').getBoundingClientRect();
            const col = (name) => [...document.querySelectorAll('.t-col')]
              .find((c) => c.querySelector('h2')?.textContent.trim() === name).getBoundingClientRect();
            return [Math.ceil(col('Done').right - board.right), Math.ceil(board.right - col('Cancelled').left)];
          });
          if (short > 0) throw new Error(`Done needs ${short}px more than --width ${WIDTH} gives it.`);
          if (sliver > 0 && WIDTH < 2000) console.log(`note      ${sliver}px of Cancelled shows at the right edge`);
        }
        await page.screenshot({ path: file });
        await context.close();
        const { size } = await stat(file);
        console.log(`captured  ${relative(ROOT, file)}  ${Math.round(size / 1024)} KB at ${scale}x`);
        if (size <= MAX_BYTES) break;
        if (scale === 1.5) throw new Error(`${relative(ROOT, file)} is still over 600 KB at 1.5x.`);
      }
    }
  }
}

let cleaning = null;
const cleanUp = () => (cleaning ??= tidy());

async function tidy() {
  if (browser) await browser.close().catch(() => {});
  if (host && host.exitCode === null) {
    const ended = new Promise((r) => host.once('exit', r));
    host.kill();
    await ended;
  }
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  if (created) {
    const admin = await sqlserver.connect(withDb(BASE, 'master'));
    try {
      await admin.batch(`ALTER DATABASE [${DB}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${DB}];`);
      console.log(`dropped   ${DB}`);
    } finally {
      await admin.close();
    }
  }
}

/** A port nothing is listening on. */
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
async function waitForBoard(origin, path, log) {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    if (host.exitCode !== null) throw new Error(`the host app exited (${host.exitCode}):\n${log.join('')}`);
    try {
      const res = await fetch(new URL(path, origin), { redirect: 'manual' });
      await res.arrayBuffer();
      if (res.status < 500) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`the host app never served the board:\n${log.join('')}`);
}

// Ctrl-C still drops the database and removes the project.
process.once('SIGINT', () => {
  console.error('interrupted; cleaning up');
  cleanUp().finally(() => process.exit(130));
});

let failed = false;
try {
  await main();
} catch (err) {
  failed = true;
  console.error(err);
} finally {
  await cleanUp().catch((err) => {
    failed = true;
    console.error(`Clean-up failed; drop ${DB} and remove ${dir} by hand.`, err);
  });
}
process.exit(failed ? 1 : 0);
