// Unit tests: everything that can be checked without a database.
// The database behaviour that actually matters - locking, type behaviour, the
// skew gate against a real trout_meta - is in database.integration.test.mjs and needs a
// real SQL Server, deliberately, because an in-memory fake would not be testing
// the thing being tested.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { newId, isId, ID_LENGTH } from '../lib/ids.mjs';
import { compareVersions, assessSkew } from '../lib/skew.mjs';
import { assertAdditive, listMigrations } from '../lib/migrate.mjs';
import { parseConnectionString } from '../lib/dialects/sqlserver.mjs';
import { rewriteParams } from '../lib/dialects/postgres.mjs';
import { STATUSES, PRIORITIES } from '../lib/version.mjs';
import { configPathFor, findProjectRoot, configSource, saveConfig, loadConfig } from '../lib/config.mjs';
import { troutTableNames, resolveTables, grantStatements, grantScript } from '../lib/grants.mjs';
import { DEFAULT_PIPELINE, environmentRank, extractTaskKeys, pipelineFor } from '../lib/releases.mjs';

test('ids are 12 base32 characters without the ambiguous letters', () => {
  for (let i = 0; i < 500; i++) {
    const id = newId();
    assert.equal(id.length, ID_LENGTH);
    assert.ok(isId(id));
    assert.ok(!/[ILOU]/.test(id), `${id} contains an ambiguous letter`);
  }
});

test('ids do not collide across a large batch', () => {
  const seen = new Set();
  for (let i = 0; i < 50000; i++) seen.add(newId());
  assert.equal(seen.size, 50000);
});

test('version comparison handles ragged version strings', () => {
  assert.equal(compareVersions('0.1.0', '0.1.0'), 0);
  assert.equal(compareVersions('0.1', '0.1.0'), 0);
  assert.equal(compareVersions('0.1.0', '0.2.0'), -1);
  assert.equal(compareVersions('1.0.0', '0.9.9'), 1);
  assert.equal(compareVersions('0.10.0', '0.9.0'), 1);
});

test('a client below min_client_version refuses writes', () => {
  const skew = assessSkew(
    { schema_version: 3, min_client_version: '0.4.0' },
    { pluginVersion: '0.3.9', schemaVersion: 3 }
  );
  assert.equal(skew.level, 'refuse');
  assert.equal(skew.writable, false);
  assert.match(skew.message, /0\.4\.0/);
});

test('a client below schema_version warns but keeps working', () => {
  const skew = assessSkew(
    { schema_version: 4, min_client_version: '0.1.0' },
    { pluginVersion: '0.1.0', schemaVersion: 2 }
  );
  assert.equal(skew.level, 'warn');
  assert.equal(skew.writable, true);
});

test('a client ahead of the database is told to migrate, not blocked', () => {
  const skew = assessSkew(
    { schema_version: 1, min_client_version: '0.1.0' },
    { pluginVersion: '0.2.0', schemaVersion: 2 }
  );
  assert.equal(skew.level, 'warn');
  assert.equal(skew.writable, true);
  assert.match(skew.message, /migrate/);
});

test('a matching client is ok', () => {
  const skew = assessSkew(
    { schema_version: 1, min_client_version: '0.0.0' },
    { pluginVersion: '0.1.0', schemaVersion: 1 }
  );
  assert.equal(skew.level, 'ok');
  assert.equal(skew.message, null);
});

test('destructive migrations are refused', () => {
  const cases = [
    'DROP TABLE trout_tasks;',
    'ALTER TABLE trout_tasks DROP COLUMN description;',
    'ALTER TABLE trout_tasks ALTER COLUMN title NVARCHAR(100) NOT NULL;',
    "EXEC sp_rename 'trout_tasks.title', 'name', 'COLUMN';",
    'ALTER TABLE trout_tasks RENAME TO trout_work;',
    'TRUNCATE TABLE trout_task_events;',
  ];
  for (const text of cases) {
    assert.throws(
      () => assertAdditive({ filename: '002_bad.sql', text }),
      /additive only/,
      `should have refused: ${text}`
    );
  }
});

test('additive migrations pass, and the word drop in a comment does not trip it', () => {
  assertAdditive({
    filename: '002_ok.sql',
    text: '-- we will never DROP TABLE anything\nALTER TABLE trout_tasks ADD estimate FLOAT NULL;\nGO\n',
  });
});

test('the shipped migrations are additive and numbered consistently in both dialects', async () => {
  const sqlserver = await listMigrations('sqlserver');
  const postgres = await listMigrations('postgres');
  assert.ok(sqlserver.length >= 1);
  assert.deepEqual(
    sqlserver.map((m) => m.version),
    postgres.map((m) => m.version),
    'the two dialect directories have drifted apart'
  );
  for (const m of sqlserver) assertAdditive(m);
  for (const m of postgres) assertAdditive(m);
});

test('both dialects create the same tables', async () => {
  const names = (files, re) => new Set(
    files.flatMap((m) => [...m.text.matchAll(re)].map((x) => x[1]))
  );
  const ss = names(await listMigrations('sqlserver'), /CREATE TABLE (trout_\w+)/g);
  const pg = names(await listMigrations('postgres'), /CREATE TABLE IF NOT EXISTS (trout_\w+)/g);
  assert.deepEqual([...ss].sort(), [...pg].sort());
});

test('no CHECK constraint pins the status or priority vocabulary', async () => {
  // An older client meeting a status it does not recognise must render the raw
  // string, and a new canonical value must not need a constraint drop.
  for (const dialect of ['sqlserver', 'postgres']) {
    for (const m of await listMigrations(dialect)) {
      assert.ok(
        !/CHECK\s*\([^)]*\bstatus\b/i.test(m.text),
        `${dialect}/${m.filename} constrains status`
      );
      assert.ok(
        !/CHECK\s*\([^)]*\bpriority\b/i.test(m.text),
        `${dialect}/${m.filename} constrains priority`
      );
    }
  }
});

test('the canonical vocabulary is the one the spec fixed', () => {
  assert.deepEqual(STATUSES, [
    'backlog', 'needs_triage', 'todo', 'in_progress', 'blocked', 'in_review', 'done', 'cancelled',
  ]);
  assert.deepEqual(PRIORITIES, ['none', 'low', 'medium', 'high', 'urgent']);
});

test('ADO.NET connection strings parse into a tedious config', () => {
  const c = parseConnectionString(
    'Server=tcp:db.example.net,1433;Initial Catalog=Trout;User ID=trout_app;'
    + 'Password=s3cret;Encrypt=True;TrustServerCertificate=False;Application Name=Acme'
  );
  assert.equal(c.server, 'db.example.net');
  assert.equal(c.options.port, 1433);
  assert.equal(c.options.database, 'Trout');
  assert.equal(c.options.encrypt, true);
  assert.equal(c.options.trustServerCertificate, false);
  assert.equal(c.options.appName, 'Acme');
  assert.equal(c.authentication.options.userName, 'trout_app');
  assert.equal(c.authentication.options.password, 's3cret');
});

test('named instances and short-form keys parse', () => {
  const c = parseConnectionString(
    'Data Source=WORKSTATION\\SQLEXPRESS;Database=Trout;UID=sa;PWD=pw;TrustServerCertificate=true'
  );
  assert.equal(c.server, 'WORKSTATION');
  assert.equal(c.options.instanceName, 'SQLEXPRESS');
  assert.equal(c.options.trustServerCertificate, true);
  assert.equal(c.authentication.options.userName, 'sa');
});

test('integrated security is refused with an explanation rather than silently ignored', () => {
  assert.throws(
    () => parseConnectionString('Server=.;Database=Trout;Integrated Security=SSPI'),
    /Integrated Security/
  );
});

test('the postgres adapter rewrites @named parameters positionally', () => {
  const { text, values } = rewriteParams(
    'SELECT 1 FROM trout_tasks WHERE app_id = @appId AND board_id = @boardId AND app_id = @appId',
    { appId: 'AAA', boardId: 'BBB' }
  );
  assert.equal(text, 'SELECT 1 FROM trout_tasks WHERE app_id = $1 AND board_id = $2 AND app_id = $1');
  assert.deepEqual(values, ['AAA', 'BBB']);
});

// --- config: one file per project, not one per plugin install ---------------

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Runs fn with the config store and the active project pointed somewhere safe. */
async function inStore(fn) {
  const home = await mkdtemp(join(tmpdir(), 'trout-home-'));
  const before = { home: process.env.TROUT_HOME, project: process.env.TROUT_PROJECT, config: process.env.TROUT_CONFIG };
  process.env.TROUT_HOME = home;
  delete process.env.TROUT_CONFIG;
  try {
    return await fn(home);
  } finally {
    for (const [k, v] of [['TROUT_HOME', before.home], ['TROUT_PROJECT', before.project], ['TROUT_CONFIG', before.config]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

test('two projects get two configs, so a second host repo cannot overwrite the first', async () => {
  await inStore(() => {
    const a = configPathFor('/work/acme');
    const b = configPathFor('/work/otherapp');
    assert.notEqual(a, b);
    assert.match(a, /acme-[0-9a-f]{8}\.json$/);
    assert.match(b, /otherapp-[0-9a-f]{8}\.json$/);
    // Two repos of the same name in different places are still two projects.
    assert.notEqual(configPathFor('/work/app'), configPathFor('/elsewhere/app'));
  });
});

test('the same project reached differently is one config', async () => {
  await inStore(() => {
    const plain = configPathFor(repoRoot);
    assert.equal(configPathFor(`${repoRoot}/`), plain);
    assert.equal(configPathFor(repoRoot.replace(/\\/g, '/')), plain);
    if (process.platform === 'win32') assert.equal(configPathFor(repoRoot.toUpperCase()), plain);
  });
});

test('a command run inside a repository belongs to the repository, not the subdirectory', () => {
  assert.equal(findProjectRoot(join(repoRoot, 'lib', 'dialects')), repoRoot);
});

test('TROUT_CONFIG still names a file outright', async () => {
  await inStore(() => {
    process.env.TROUT_CONFIG = '/tmp/somewhere.json';
    const source = configSource();
    assert.equal(source.kind, 'override');
    assert.equal(source.path, '/tmp/somewhere.json');
  });
});

test('an unrelated project is never handed the old plugin-root config', async () => {
  await inStore(() => {
    // The legacy file belongs to whichever host repo it was pointed at. Another
    // project falling back to it would be the bug this store exists to fix.
    const source = configSource({ project: join(tmpdir(), 'not-a-trout-host') });
    assert.equal(source.kind, 'project');
    assert.equal(source.path, configPathFor(join(tmpdir(), 'not-a-trout-host')));
  });
});

test('a config saved in one project is not read by another', async () => {
  await inStore(async (home) => {
    const a = join(home, 'projA');
    const b = join(home, 'projB');
    await mkdir(a); await mkdir(b);

    process.env.TROUT_PROJECT = a;
    const written = await saveConfig({ appSlug: 'acme', connectionString: 'Server=a' });
    assert.equal((await loadConfig()).appSlug, 'acme');
    assert.equal((await loadConfig()).projectPath, a);

    process.env.TROUT_PROJECT = b;
    await saveConfig({ appSlug: 'otherapp', connectionString: 'Server=b' });
    assert.equal((await loadConfig()).appSlug, 'otherapp');

    process.env.TROUT_PROJECT = a;
    assert.equal((await loadConfig()).appSlug, 'acme');
    assert.notEqual(written, configPathFor(b));
  });
});

// ------------------------------------------------------------------- grants ---

test('the grants cover every table the migrations create, in both dialects', async () => {
  const names = await troutTableNames('sqlserver');
  assert.ok(names.includes('trout_tasks') && names.includes('trout_attachment_content'));
  assert.ok(names.every((n) => n.startsWith('trout_')));
  // The list is read from the SQL rather than kept by hand, so a migration that
  // adds a table cannot quietly leave a login unable to read it - and the two
  // dialects are kept in step, so the second one stays a port.
  assert.deepEqual(await troutTableNames('postgres'), names);
});

test('the app login gets one DELETE and the agent login gets none', async () => {
  const tables = await resolveTables('sqlserver');
  const app = grantStatements({ dialect: 'sqlserver', login: 'trout_app', kind: 'app', tables });
  const agent = grantStatements({ dialect: 'sqlserver', login: 'trout_agent', kind: 'agent', tables });

  assert.deepEqual(
    app.filter((s) => s.includes('GRANT DELETE')),
    ['GRANT DELETE ON [dbo].[trout_attachment_content] TO [trout_app];']
  );
  assert.deepEqual(agent.filter((s) => s.includes('DELETE')), [], 'the agent never removes a file');

  // Least privilege is the point: no DDL, nothing outside trout_, and the two
  // tables only a migration writes are readable and no more.
  assert.ok(!app.some((s) => /\b(ALTER|CREATE|DROP|db_owner|CONTROL)\b/i.test(s)));
  assert.ok(app.every((s) => /ON \[dbo\]\.\[trout_/.test(s)));
  for (const t of ['trout_meta', 'trout_migrations']) {
    assert.ok(app.includes(`GRANT SELECT ON [dbo].[${t}] TO [trout_app];`), `${t} is SELECT only`);
  }
});

test('a login name that would need escaping is refused rather than escaped', async () => {
  const tables = await resolveTables('sqlserver');
  for (const login of ['trout]; DROP TABLE trout_tasks --', 'trout app', '', null]) {
    assert.throws(() => grantStatements({ dialect: 'sqlserver', login, kind: 'app', tables }), /not usable/);
  }
  assert.throws(
    () => grantStatements({ dialect: 'sqlserver', login: 'ok', kind: 'root', tables }),
    /Unknown login kind/
  );
});

test('the printed script says what it does not do, and quotes for its dialect', async () => {
  const script = grantScript({
    dialect: 'sqlserver',
    login: 'trout_app',
    kind: 'app',
    tables: await resolveTables('sqlserver'),
  });
  assert.match(script, /--\s+CREATE LOGIN \[trout_app\] WITH PASSWORD/, 'the password is left to a human');
  assert.ok(!script.split('\n').some((l) => l.startsWith('CREATE LOGIN')), 'and only ever as a comment');
  assert.match(script, /no DDL/);
  assert.match(script, /GRANT DELETE ON \[dbo\]\.\[trout_attachment_content\]/);

  const pg = grantScript({
    dialect: 'postgres',
    login: 'trout_app',
    kind: 'app',
    tables: await resolveTables('postgres'),
  });
  assert.match(pg, /GRANT USAGE ON SCHEMA "public" TO "trout_app";/);
  assert.match(pg, /GRANT SELECT, INSERT, UPDATE ON "public"\."trout_tasks" TO "trout_app";/);
});

// ------------------------------------------------------------------ releases --
// Where a release has got to is the one thing on the board that is derived rather
// than stored, and pipeline_rank is what "furthest" means. Both of the pure parts
// are here; the derivation itself needs a database and is in
// releases.integration.test.mjs.

test('an environment ranks by the project pipeline, and an unknown one ranks below all of them', () => {
  assert.equal(environmentRank('staging'), DEFAULT_PIPELINE.indexOf('staging') + 1);
  assert.ok(environmentRank('production') > environmentRank('staging'));
  assert.equal(environmentRank('PRODUCTION'), environmentRank('production'), 'case is not an environment');
  assert.equal(environmentRank('sams-laptop'), 0, 'off the pipeline, not past the end of it');

  // A project that names its own pipeline gets its own order, whatever the
  // default thinks of those names.
  const rings = ['ring0', 'production', 'staging'];
  assert.equal(environmentRank('ring0', rings), 1);
  assert.ok(environmentRank('staging', rings) > environmentRank('production', rings));
  assert.equal(environmentRank('qa', rings), 0);
});

test('the pipeline comes from the project config, falling back to the default order', () => {
  assert.deepEqual(pipelineFor(null), DEFAULT_PIPELINE);
  assert.deepEqual(pipelineFor({ environments: [] }), DEFAULT_PIPELINE);
  assert.deepEqual(pipelineFor({ environments: [' staging ', '', 'live'] }), ['staging', 'live'],
    'trimmed, and a blank entry is not an environment');
});

test('task keys are read out of a commit range, and only this app\'s', () => {
  const log = [
    'ACME-142 fix the chunker',
    'Merge pull request #12 from feature/acme-147-export (ACME-147)',
    'JIRA-8 nothing to do with us',
    'INI-3 initech rota, another board in this app',
    'ACME-142 follow-up: the same task twice',
    'no key at all - invisible to release linking',
    'ACME-1423 a different task, not a prefix of the first',
  ].join('\n');

  assert.deepEqual(extractTaskKeys(log, ['ACME', 'INI']), ['ACME-142', 'ACME-147', 'INI-3', 'ACME-1423'],
    'first appearance order, deduplicated, normalised to the board\'s casing');
  assert.deepEqual(extractTaskKeys(log, ['ACME']), ['ACME-142', 'ACME-147', 'ACME-1423'],
    'a board that is not in this app is not scanned for');
  assert.deepEqual(extractTaskKeys(log, []), []);
  assert.deepEqual(extractTaskKeys('', ['ACME']), []);
  assert.deepEqual(extractTaskKeys('XACME-1 and ACME-1x are not keys', ['ACME']), []);
  // A prefix with regex punctuation in it is matched literally, not compiled.
  assert.deepEqual(extractTaskKeys('A.B-4 and AXB-4', ['A.B']), ['A.B-4']);

  // Keys are issued without leading zeros, so somebody's ACME-0142 means ACME-142:
  // linking it beats reporting a task that plainly exists as not found.
  assert.deepEqual(extractTaskKeys('ACME-0142 padded, ACME-142 not', ['ACME']), ['ACME-142'],
    'the same task, written twice, linked once');
  assert.deepEqual(extractTaskKeys('ACME-007', ['ACME']), ['ACME-7']);
  assert.deepEqual(extractTaskKeys('ACME-0', ['ACME']), ['ACME-0'], 'a lone zero is a number, not padding');
});

test('a database initialised before the 001 comment rewording still matches', async () => {
  // The recorded checksum of 001_init.sql from before its sample comments were
  // reworded. The SQL is unchanged, so that database must not be told its
  // applied migration was edited.
  const legacy = '6e2fb6e89ebd9232a376bbbf479ea9d4fb7c740b120786a7b779048d2438e1f5';
  const [first] = await listMigrations('sqlserver');
  assert.equal(first.version, 1);
  assert.ok(first.accepted.includes(first.checksum));
  assert.ok(first.accepted.includes(legacy));
  for (const m of await listMigrations('postgres')) assert.deepEqual(m.accepted, [m.checksum]);
});
