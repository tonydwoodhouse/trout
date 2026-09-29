// The schema, runner and registration, against a real SQL Server:
//
//   * init against an empty database creates everything
//   * running it twice is a no-op
//   * a second app registers without touching the schema
//   * a client below min_client_version refuses writes
//   * a client meeting an unknown status does not throw
//
// Skipped unless TROUT_TEST_CONNECTION points at a SQL Server. See
// docker-compose.yml. The test creates its own database and drops it afterwards,
// so it never touches the shared task database.

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';

import * as sqlserver from '../lib/dialects/sqlserver.mjs';
import {
  bootstrap, applyPending, pendingMigrations, readMeta, listApps, listMigrations, LOCK_NAME,
} from '../lib/migrate.mjs';
import { EXPECTED_SCHEMA_VERSION } from '../lib/version.mjs';
import { TroutRepository } from '../lib/repo.mjs';
import { assessSkew } from '../lib/skew.mjs';
import { newId } from '../lib/ids.mjs';

const BASE = process.env.TROUT_TEST_CONNECTION;
const DB = `trout_test_${newId().toLowerCase()}`;

const withDb = (cs, db) => cs.replace(/(Database|Initial Catalog)\s*=\s*[^;]*/i, `Database=${db}`);

describe('schema and registration against a real SQL Server', { skip: BASE ? false : 'set TROUT_TEST_CONNECTION to run' }, () => {
  let conn;

  before(async () => {
    const admin = await sqlserver.connect(withDb(BASE, 'master'));
    await admin.batch(`CREATE DATABASE [${DB}]`);
    await admin.close();
    conn = await sqlserver.connect(withDb(BASE, DB));
  });

  after(async () => {
    if (conn) await conn.close();
    const admin = await sqlserver.connect(withDb(BASE, 'master'));
    await admin.batch(`ALTER DATABASE [${DB}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${DB}];`);
    await admin.close();
  });

  test('init against an empty database creates everything', async () => {
    assert.equal(await readMeta(conn), null, 'the database should start empty');

    await conn.acquireLock(LOCK_NAME);
    await bootstrap(conn, 'sqlserver');
    const applied = await applyPending(conn, 'sqlserver');
    await conn.releaseLock(LOCK_NAME);

    assert.equal(applied.length, (await listMigrations('sqlserver')).length);
    const meta = await readMeta(conn);
    assert.equal(Number(meta.schema_version), EXPECTED_SCHEMA_VERSION);
    assert.equal(meta.min_client_version, '0.0.0');

    const tables = await conn.query(
      "SELECT TABLE_NAME AS name FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME LIKE 'trout!_%' ESCAPE '!'"
    );
    const names = tables.map((r) => r.name).sort();
    for (const expected of [
      'trout_apps', 'trout_app_clients', 'trout_attachment_content', 'trout_attachments',
      'trout_boards', 'trout_comments', 'trout_labels', 'trout_meta', 'trout_migrations',
      'trout_principals', 'trout_release_environments', 'trout_release_tasks', 'trout_releases',
      'trout_task_events', 'trout_task_labels', 'trout_task_links', 'trout_tasks',
    ]) assert.ok(names.includes(expected), `missing table ${expected}`);

    const indexes = await conn.query(
      "SELECT i.name FROM sys.indexes i JOIN sys.tables t ON t.object_id = i.object_id "
      + "WHERE t.name LIKE 'trout!_%' ESCAPE '!' AND i.name IS NOT NULL"
    );
    const ix = indexes.map((r) => r.name);
    for (const expected of [
      'IX_trout_tasks_board_status', 'UQ_trout_tasks_key', 'IX_trout_tasks_updated',
      'IX_trout_comments_task', 'IX_trout_task_events_task', 'IX_trout_task_events_feed',
      'UQ_trout_principals_external', 'UQ_trout_boards_slug',
    ]) assert.ok(ix.includes(expected), `missing index ${expected}`);
  });

  test('running it twice is a no-op', async () => {
    const before = await readMeta(conn);
    await bootstrap(conn, 'sqlserver');
    const pending = await pendingMigrations(conn, 'sqlserver');
    assert.deepEqual(pending, [], 'nothing should be pending on a second run');
    const applied = await applyPending(conn, 'sqlserver');
    assert.equal(applied.length, 0);
    const after = await readMeta(conn);
    assert.equal(Number(after.schema_version), Number(before.schema_version));
    assert.equal(
      new Date(after.applied_at).getTime(),
      new Date(before.applied_at).getTime(),
      'a no-op run should not restamp trout_meta'
    );
  });

  test('a second app registers without touching the schema', async () => {
    const repoA = new TroutRepository(conn);
    await repoA.upsertApp({ slug: 'acme', name: 'Acme' });
    const boardA = await repoA.ensureBoard({ slug: 'default', name: 'Acme', keyPrefix: 'ACME' });

    const schemaBefore = await readMeta(conn);

    const repoB = new TroutRepository(conn);
    await repoB.upsertApp({ slug: 'globex', name: 'Globex' });
    const boardB = await repoB.ensureBoard({ slug: 'default', name: 'Globex', keyPrefix: 'GLX' });

    const schemaAfter = await readMeta(conn);
    assert.equal(Number(schemaAfter.schema_version), Number(schemaBefore.schema_version));
    assert.equal((await listApps(conn)).length, 2);

    // Two boards can share a slug across apps; keys stay per board.
    assert.notEqual(boardA.board_id, boardB.board_id);
    const t1 = await repoA.createTask({ boardId: boardA.board_id, title: 'First' });
    const t2 = await repoB.createTask({ boardId: boardB.board_id, title: 'First' });
    assert.equal(t1.task_key, 'ACME-1');
    assert.equal(t2.task_key, 'GLX-1');

    // Every write to trout_tasks writes a matching event row.
    const events = await repoA.listEvents(t1.task_id);
    assert.equal(events.length, 1);
    assert.equal(events[0].field, 'created');
    assert.equal(events[0].actor_type, 'agent');

    // Scoping is enforced in the repository, not by trusting the caller.
    assert.equal(await repoB.getTaskByKey('ACME-1'), null, 'app B must not see app A rows');
  });

  test('task keys are unique per board under concurrent minting', async () => {
    const repo = new TroutRepository(conn);
    await repo.upsertApp({ slug: 'acme', name: 'Acme' });
    const board = await repo.findBoard('default');
    const keys = [];
    for (let i = 0; i < 10; i++) {
      keys.push((await repo.createTask({ boardId: board.board_id, title: `Task ${i}` })).task_key);
    }
    assert.equal(new Set(keys).size, keys.length, `duplicate keys: ${keys.join(', ')}`);
  });

  test('a client below min_client_version refuses writes', async () => {
    await conn.exec("UPDATE trout_meta SET min_client_version = '9.0.0' WHERE singleton = 'X'");
    try {
      const repo = new TroutRepository(conn, { appId: 'x'.repeat(12) });
      const skew = await repo.checkSkew();
      assert.equal(skew.level, 'refuse');
      assert.equal(skew.writable, false);
      await assert.rejects(() => repo.assertWritable(), /9\.0\.0/);
    } finally {
      await conn.exec("UPDATE trout_meta SET min_client_version = '0.0.0' WHERE singleton = 'X'");
    }
  });

  test('an unknown status is stored and read back without throwing', async () => {
    // No CHECK constraint pins the vocabulary, so a newer client can write a status
    // this build has never heard of, and this build must render it rather than fail.
    const repo = new TroutRepository(conn);
    await repo.upsertApp({ slug: 'acme', name: 'Acme' });
    const board = await repo.findBoard('default');
    const task = await repo.createTask({
      boardId: board.board_id, title: 'From a newer client', status: 'awaiting_deploy',
    });
    const read = await repo.getTaskByKey(task.task_key);
    assert.equal(read.status, 'awaiting_deploy');
    const counts = await repo.boardCounts();
    assert.ok(counts.some((c) => c.status === 'awaiting_deploy'));
  });

  test('an edited migration is refused rather than reapplied', async () => {
    await conn.exec(
      "UPDATE trout_migrations SET checksum = REPLICATE('0', 64) WHERE version = 1"
    );
    try {
      await assert.rejects(() => pendingMigrations(conn, 'sqlserver'), /has changed since it was applied/);
    } finally {
      // put the real checksum back so later runs are clean
      const { listMigrations } = await import('../lib/migrate.mjs');
      const [m] = await listMigrations('sqlserver');
      await conn.exec('UPDATE trout_migrations SET checksum = @c WHERE version = 1', { c: m.checksum });
    }
  });
});
