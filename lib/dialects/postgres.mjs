// Postgres dialect - not a v1 target, and deliberately present anyway.
//
// sql/postgres/ is kept in step with sql/sqlserver/ so the second dialect is a
// port rather than a refactor, and this module exists so nothing in the runner
// can quietly assume T-SQL: the same interface, a different lock, a different
// parameter syntax.
//
// `pg` is not a dependency yet. Installing it and filling in the driver below is
// the whole of the work; nothing above this file should need to change.

export const name = 'postgres';

/** @name parameters, so migrations and repositories read the same in both dialects. */
export function rewriteParams(sql, params) {
  const order = [];
  const text = sql.replace(/@([A-Za-z_][A-Za-z0-9_]*)/g, (_, key) => {
    let i = order.indexOf(key);
    if (i < 0) { order.push(key); i = order.length - 1; }
    return `$${i + 1}`;
  });
  return { text, values: order.map((k) => (params?.[k] ?? null)) };
}

export function parseConnectionString(cs) {
  return { connectionString: String(cs) };
}

export async function connect() {
  throw new Error(
    'The Postgres dialect is not wired up yet. sql/postgres/ carries the schema so the port '
    + 'is a port, but v1 targets SQL Server only. Add the `pg` dependency and implement '
    + 'lib/dialects/postgres.mjs against the same interface as sqlserver.mjs '
    + '(query, queryOne, exec, batch, transaction, acquireLock via pg_advisory_lock, close, '
    + 'lockedSelect via FOR UPDATE - see lockedSelect below, broken).'
  );
}

/**
 * The Postgres half of SqlServerConnection#lockedSelect, for when connect()
 * exists. `range` has no FOR UPDATE equivalent - Postgres has no key-range
 * locks - so the port will need SERIALIZABLE or a unique index on
 * (app_id, label) plus a retry to say the same thing.
 */
export function lockedSelect(columns, table, where, { range = false } = {}) {
  if (range) throw new Error('lockedSelect({ range }) needs SERIALIZABLE or a unique index in Postgres.');
  return `SELECT ${columns} FROM ${table} WHERE ${where} FOR UPDATE`;
}

export const utcNow = () => new Date();
