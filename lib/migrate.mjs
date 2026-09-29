// The migration runner.
//
// Rules this file exists to enforce, in the spec's words:
//   Additive only  - new nullable columns, new tables, new indexes. The runner
//                    cannot police the contents of a .sql file, so it polices the
//                    obvious hazards and refuses the rest loudly.
//   Never automatic - callers reach this through /trout:migrate alone. Nothing here
//                     runs on app startup, and /trout:init does not migrate an
//                     existing database as a side effect.
//   Locked         - the whole run is wrapped in a session-scoped advisory lock,
//                    and each file applies inside its own transaction, recorded in
//                    trout_meta in that same transaction.
//   Confirmed      - the caller is handed the list of apps that will be affected
//                    and must confirm naming them.
//
// One database, many apps, each on whatever plugin version it last installed. The
// database is the authority; the runner reports, it does not assume.

import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { INITIAL_MIN_CLIENT_VERSION, PLUGIN_VERSION } from './version.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const LOCK_NAME = 'trout:migrations';

const FORBIDDEN = [
  { re: /\bDROP\s+TABLE\b/i, what: 'DROP TABLE' },
  { re: /\bDROP\s+COLUMN\b/i, what: 'DROP COLUMN' },
  { re: /\bALTER\s+COLUMN\b/i, what: 'ALTER COLUMN' },
  { re: /\bsp_rename\b/i, what: 'sp_rename' },
  { re: /\bRENAME\s+(TO|COLUMN)\b/i, what: 'RENAME' },
  { re: /\bTRUNCATE\s+TABLE\b/i, what: 'TRUNCATE TABLE' },
];

export function sqlDir(dialect) {
  return join(here, '..', 'sql', dialect);
}

// Checksums an applied migration may carry from before a comment-only edit.
// An applied migration is history, so its SQL never changes; its comments were
// reworded once (sample values in 001_init.sql), and databases initialised
// before that recorded the old text's checksum. Each entry here was checked to
// differ from the file on disk in comments alone. Never add one for a change to
// the SQL itself - that is a new numbered migration.
const SUPERSEDED = {
  sqlserver: {
    1: ['6e2fb6e89ebd9232a376bbbf479ea9d4fb7c740b120786a7b779048d2438e1f5'],
  },
};

function checksum(text) {
  return createHash('sha256').update(text.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

/** Numbered migrations in a dialect directory. 000_bootstrap is handled separately. */
export async function listMigrations(dialect) {
  const dir = sqlDir(dialect);
  const files = (await readdir(dir)).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort();
  const out = [];
  for (const filename of files) {
    const version = parseInt(filename.slice(0, 3), 10);
    if (version === 0) continue; // bootstrap
    const text = await readFile(join(dir, filename), 'utf8');
    const sum = checksum(text);
    out.push({ version, filename, text, checksum: sum, accepted: [sum, ...(SUPERSEDED[dialect]?.[version] ?? [])] });
  }
  return out;
}

/**
 * Refuse a migration that would break an app still running last quarter's
 * scaffold. This is a guard rail, not a parser: it catches the destructive
 * statements, and the review of a new migration file is still a human job.
 */
export function assertAdditive(migration) {
  const stripped = migration.text.replace(/--[^\n]*/g, '');
  for (const { re, what } of FORBIDDEN) {
    if (re.test(stripped)) {
      throw new Error(
        `${migration.filename} contains ${what}. Migrations are additive only: new nullable `
        + 'columns, new tables, new indexes. A drop or a narrowing breaks every app still '
        + 'running an older scaffold.'
      );
    }
  }
}

export async function readMeta(conn) {
  const exists = await conn.queryOne(
    "SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME = 'trout_meta'"
  );
  if (!exists || Number(exists.n) === 0) return null;
  return conn.queryOne(
    'SELECT schema_version, min_client_version, applied_at FROM trout_meta WHERE singleton = \'X\''
  );
}

export async function listApps(conn) {
  const meta = await readMeta(conn);
  if (!meta) return [];
  return conn.query(
    'SELECT app_id, slug, name, plugin_version, last_seen_at FROM trout_apps ORDER BY slug'
  );
}

/** Create trout_meta and trout_migrations if they are missing, and seed the single row. */
export async function bootstrap(conn, dialect) {
  const text = await readFile(join(sqlDir(dialect), '000_bootstrap.sql'), 'utf8');
  await conn.batch(text);
  const meta = await readMeta(conn);
  if (!meta) {
    await conn.exec(
      'INSERT INTO trout_meta (singleton, schema_version, min_client_version, applied_at) '
      + "VALUES ('X', 0, @minClient, @now)",
      { minClient: INITIAL_MIN_CLIENT_VERSION, now: new Date() }
    );
    return { created: true };
  }
  return { created: false };
}

export async function pendingMigrations(conn, dialect) {
  const all = await listMigrations(dialect);
  const applied = await conn.query('SELECT version, filename, checksum FROM trout_migrations');
  const byVersion = new Map(applied.map((r) => [Number(r.version), r]));

  for (const m of all) {
    const prior = byVersion.get(m.version);
    if (prior && !m.accepted.includes(prior.checksum)) {
      throw new Error(
        `${m.filename} has changed since it was applied to this database `
        + `(recorded ${prior.checksum.slice(0, 12)}, on disk ${m.checksum.slice(0, 12)}). `
        + 'An applied migration is history and must not be edited - add a new numbered file instead.'
      );
    }
  }
  return all.filter((m) => !byVersion.has(m.version));
}

/**
 * Apply the pending migrations. The caller owns the lock and the confirmation;
 * this function assumes both have happened.
 *
 * @param {object} conn      an open dialect connection holding the migration lock
 * @param {string} dialect
 * @param {{appliedBy?:string, onApplied?:Function}} [opts]
 */
export async function applyPending(conn, dialect, opts = {}) {
  const pending = await pendingMigrations(conn, dialect);
  const applied = [];

  for (const m of pending) {
    assertAdditive(m);
    // DDL batches cannot be split across a transaction boundary by the driver, so
    // the file runs first and is recorded in a transaction that also moves
    // schema_version. A crash between the two leaves the guarded, idempotent DDL
    // to be re-run harmlessly on the next attempt.
    await conn.batch(m.text);
    await conn.transaction(async (tx) => {
      await tx.exec(
        'INSERT INTO trout_migrations (version, filename, checksum, applied_at, applied_by) '
        + 'VALUES (@version, @filename, @checksum, @now, @by)',
        {
          version: m.version,
          filename: m.filename,
          checksum: m.checksum,
          now: new Date(),
          by: opts.appliedBy ?? `trout ${PLUGIN_VERSION}`,
        }
      );
      await tx.exec(
        'UPDATE trout_meta SET schema_version = @version, applied_at = @now '
        + "WHERE singleton = 'X' AND schema_version < @version",
        { version: m.version, now: new Date() }
      );
    });
    applied.push(m);
    opts.onApplied?.(m);
  }
  return applied;
}
