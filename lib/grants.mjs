// The database grants, as something a machine can produce and check.
//
// Without attachments the runtime login would need one sentence to describe -
// SELECT, INSERT, UPDATE on trout_ tables and nothing else - and printed
// instructions would be enough. Attachments add an exception: removing one hard-deletes its
// bytes, so the app's login needs DELETE on trout_attachment_content and on
// nothing else in the schema. An exception buried in a paragraph of install
// notes is an exception people miss, and the way it fails is a board that takes
// uploads for a month and then refuses the first removal.
//
// So the grants live here instead: generated from the table list the migrations
// actually create, printed as a script a DBA can read before running, applied
// only when asked, and checkable afterwards from the login's own connection.
// /trout:status reports what it finds, so a missing grant surfaces at install
// rather than at the first removal.

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sqlDir } from './migrate.mjs';

/** SELECT, INSERT, UPDATE on the tables a running app or agent writes to. */
export const BASE_PERMISSIONS = ['SELECT', 'INSERT', 'UPDATE'];

/**
 * The two tables only a migration writes. Nothing at runtime touches them except
 * to read the schema version, so nothing at runtime is given more than that: a
 * login that cannot write trout_meta cannot claim a migration it has not run.
 */
export const READ_ONLY_TABLES = ['trout_meta', 'trout_migrations'];

/** What a given login should hold on a given table. */
export function permissionsFor(kind, tableName) {
  if (READ_ONLY_TABLES.includes(tableName)) return ['SELECT'];
  const spec = KINDS[kind] ?? KINDS.agent;
  return spec.delete && DELETE_TABLES.includes(tableName)
    ? [...BASE_PERMISSIONS, 'DELETE']
    : [...BASE_PERMISSIONS];
}

/**
 * The one exception to never deleting, and the only table it applies to. An app
 * without this grant still shows the board, still takes uploads and still serves
 * downloads; only removing an attachment is refused, with a notice that says a
 * grant is missing and a log line naming it.
 */
export const DELETE_TABLES = ['trout_attachment_content'];

/**
 * Who the grants are for. The agent (this plugin and trout-mcp) reads attachment
 * metadata and never the bytes, so it has no reason to delete anything; the app
 * is the only thing that removes a file. Migrations are not on this list at all:
 * they run under a DDL login that is prompted for, used once and never saved.
 */
export const KINDS = {
  app: {
    label: "the app's runtime login",
    delete: true,
    what: 'the scaffolded board inside the host web app',
  },
  agent: {
    label: "the agent's login",
    delete: false,
    what: 'this plugin and trout-mcp',
  },
};

const VALID_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A login name is pasted into SQL, so it is checked rather than escaped. */
function assertIdentifier(name, what) {
  if (!VALID_NAME.test(String(name ?? ''))) {
    throw new Error(
      `"${name}" is not usable as ${what}. Letters, digits and underscores only, `
      + 'starting with a letter or underscore - a name needing brackets or quotes to be '
      + 'safe is a name this script will not write.'
    );
  }
  return name;
}

/**
 * Every trout_ table the migrations create, read from the SQL files rather than
 * from a list kept by hand: a migration that adds a table is a migration that
 * adds it to the grants, and re-running the command after /trout:migrate is how
 * a login catches up.
 */
export async function troutTableNames(dialect) {
  const dir = sqlDir(dialect);
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const names = new Set();
  for (const f of files) {
    const text = await readFile(join(dir, f), 'utf8');
    for (const m of text.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:\[?dbo\]?\.)?\[?(trout_[A-Za-z0-9_]+)\]?/gi)) {
      names.add(m[1].toLowerCase());
    }
  }
  return [...names].sort();
}

/**
 * The tables as they exist in this database, so the script names the schema they
 * are really in rather than assuming dbo. A login sees only the tables it already
 * has some permission on, which is why this is merged with the file list rather
 * than trusted alone: the tables missing from it are often the point.
 */
export async function discoverTables(conn) {
  const rows = await conn.query(
    "SELECT TABLE_SCHEMA, TABLE_NAME FROM INFORMATION_SCHEMA.TABLES "
    + "WHERE TABLE_TYPE = 'BASE TABLE' AND TABLE_NAME LIKE 'trout|_%' ESCAPE '|'"
  );
  return rows.map((r) => ({ schema: r.TABLE_SCHEMA, name: String(r.TABLE_NAME).toLowerCase() }));
}

/**
 * The table list to grant on: what the migrations create, placed in the schema
 * this database actually put them in.
 */
export async function resolveTables(dialect, conn = null) {
  const expected = await troutTableNames(dialect);
  const found = conn ? await discoverTables(conn).catch(() => []) : [];
  const schemaOf = new Map(found.map((t) => [t.name, t.schema]));
  const fallback = dialect === 'postgres' ? 'public' : 'dbo';
  // One schema for the lot: a trout schema split across two is not a thing to
  // support, so the majority wins and the odd one out would fail loudly on GRANT.
  const common = found.length ? found[0].schema : fallback;
  return expected.map((name) => ({ schema: schemaOf.get(name) ?? common, name }));
}

const quote = (dialect, ident) => (dialect === 'postgres' ? `"${ident}"` : `[${ident}]`);
const qualify = (dialect, t) => `${quote(dialect, t.schema)}.${quote(dialect, t.name)}`;

/**
 * The GRANT statements themselves, in the order they should run. These are what
 * --apply executes: no CREATE LOGIN, no password, nothing that needs a decision.
 */
export function grantStatements({ dialect, login, kind, tables }) {
  assertIdentifier(login, 'a login name');
  const spec = KINDS[kind];
  if (!spec) throw new Error(`Unknown login kind "${kind}". Known kinds: ${Object.keys(KINDS).join(', ')}.`);

  const out = [];
  if (dialect === 'postgres') {
    const schemas = [...new Set(tables.map((t) => t.schema))];
    for (const s of schemas) out.push(`GRANT USAGE ON SCHEMA ${quote(dialect, s)} TO ${quote(dialect, login)};`);
  }
  for (const t of tables) {
    const perms = permissionsFor(kind, t.name).filter((p) => p !== 'DELETE');
    out.push(`GRANT ${perms.join(', ')} ON ${qualify(dialect, t)} TO ${quote(dialect, login)};`);
  }
  if (spec.delete) {
    for (const name of DELETE_TABLES) {
      const t = tables.find((x) => x.name === name);
      if (t) out.push(`GRANT DELETE ON ${qualify(dialect, t)} TO ${quote(dialect, login)};`);
    }
  }
  return out;
}

/**
 * The whole script, comments and all: what to run, what it deliberately does not
 * do, and why one table is different from the rest. Printed by default, because
 * the person who can grant these is often not the person asking for them, and a
 * script they can read is a script they will run.
 */
export function grantScript({ dialect, login, kind, tables, pluginVersion = '', schemaVersion = null }) {
  const spec = KINDS[kind];
  const L = quote(dialect, login);
  const lines = [];
  const say = (s = '') => lines.push(s);

  say(`-- trout grants for ${spec.label} ${login}: ${spec.what}.`);
  say(`-- ${tables.length} trout_ table(s)${schemaVersion ? `, schema version ${schemaVersion}` : ''}`
    + `${pluginVersion ? `, generated by trout ${pluginVersion}` : ''}.`);
  say('--');
  say('-- Run it against the task database, as a login that can grant (db_owner, or the');
  say('-- owner of the schema). GRANT is idempotent, so re-running after a migration that');
  say('-- adds a table is the way a login catches up.');
  say();
  say('-- The login itself is a server-level object with a password, so this script does not');
  say('-- create it - nothing here should ever need to be edited before it is run:');
  if (dialect === 'postgres') {
    say(`--     CREATE ROLE ${L} LOGIN PASSWORD '<a password>';`);
  } else {
    say(`--     CREATE LOGIN ${L} WITH PASSWORD = '<a password>';`);
    say();
    say(`IF NOT EXISTS (SELECT 1 FROM sys.database_principals WHERE name = '${login}')`);
    say(`    CREATE USER ${L} FOR LOGIN ${L};`);
  }
  say();

  const statements = grantStatements({ dialect, login, kind, tables });
  const deletes = statements.filter((s) => s.startsWith('GRANT DELETE'));
  say(`-- ${READ_ONLY_TABLES.join(' and ')} are SELECT only: only a migration writes them,`);
  say('-- and migrations do not run under this login.');
  for (const s of statements) {
    if (deletes.includes(s)) continue;
    say(s);
  }
  if (deletes.length) {
    say();
    say('-- The one DELETE in the whole schema. Removing an attachment soft-deletes its');
    say('-- metadata row, so the history still reads, and hard-deletes its bytes, because');
    say('-- otherwise they sit in every backup of a shared database for ever. Without this');
    say('-- grant the board still works and still takes uploads; only removal is refused.');
    for (const s of deletes) say(s);
  } else {
    say();
    say('-- No DELETE, deliberately: the agent reads attachment metadata and never the bytes,');
    say('-- so it never removes a file. Only the app serving the board needs that grant.');
  }
  say();
  say('-- Nothing else, deliberately: no DDL, no db_owner, no rights on anything outside');
  say('-- trout_. Migrations run under a separate login with DDL rights, prompted for by');
  say('-- /trout:migrate, used once and never written to disk.');
  return lines.join('\n') + '\n';
}

/**
 * What the connected login can actually do, asked of the database rather than
 * inferred from what somebody ran. A table the login has no rights on at all is
 * invisible to it, which reads here as every permission missing - which is the
 * right answer.
 */
export async function checkGrants(conn, { dialect, tables, kind }) {
  const spec = KINDS[kind] ?? KINDS.agent;

  // Every permission either login could want, asked in one round trip. Fifty-odd
  // separate queries is nothing across a socket to localhost and most of a second
  // against a database in another region, and /trout:status asks on every report.
  const wanted = [];
  for (const table of tables) {
    for (const permission of permissionsFor('app', table.name)) wanted.push({ table, permission });
  }
  if (!wanted.length) {
    return { login: await currentLogin(conn, dialect), checked: 0, tables: 0, missing: [], attachmentDelete: null, ok: true };
  }

  // Identifiers, not values: a name that cannot be written plainly is a name this
  // does not write at all. They come from the migration files and from
  // INFORMATION_SCHEMA, so this is a guard rather than an expectation.
  const held = (t) => `${assertIdentifier(t.schema, 'a schema name')}.${assertIdentifier(t.name, 'a table name')}`;
  const select = wanted.map(({ table, permission }) => (dialect === 'postgres'
    ? `SELECT '${table.name}' AS tbl, '${permission}' AS perm, CASE WHEN to_regclass('${held(table)}') IS NULL `
      + `THEN false ELSE has_table_privilege('${held(table)}', '${permission}') END AS ok`
    : `SELECT '${table.name}' AS tbl, '${permission}' AS perm, `
      + `HAS_PERMS_BY_NAME('${held(table)}', 'OBJECT', '${permission}') AS ok`)).join(' UNION ALL ');

  const rows = await conn.query(select);
  const failed = rows
    .filter((r) => !(r.ok === true || Number(r.ok) === 1))
    .map((r) => ({ table: r.tbl, permission: r.perm }));

  // The DELETE is reported either way: an agent login that the app shares is
  // common, and nothing here can tell the difference.
  const content = tables.find((t) => t.name === DELETE_TABLES[0]);
  const attachmentDelete = content
    ? !failed.some((f) => f.table === content.name && f.permission === 'DELETE')
    : null;
  const missing = failed.filter((f) => spec.delete || f.permission !== 'DELETE');

  return {
    login: await currentLogin(conn, dialect),
    checked: wanted.length,
    tables: tables.length,
    missing,
    attachmentDelete,
    ok: missing.length === 0,
  };
}

/** Whoever this connection is. Reported so a grants answer names a login, not "you". */
export async function currentLogin(conn, dialect) {
  const sql = dialect === 'postgres' ? 'SELECT current_user AS who' : 'SELECT SUSER_SNAME() AS who';
  const row = await conn.queryOne(sql).catch(() => null);
  return row?.who ?? 'this login';
}

