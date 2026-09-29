// SQL Server dialect. tedious is pure JavaScript, so a machine needs no ODBC
// driver installed for the plugin to work - install friction is the thing a
// plugin exists to remove.
//
// Everything T-SQL-shaped lives behind this module: connection strings, batch
// separators, the advisory lock, parameter types. The runner above it knows only
// the interface.

import tedious from 'tedious';

const { Connection, Request, TYPES } = tedious;

export const name = 'sqlserver';

/** Parse an ADO.NET-style connection string, which is what a .NET host already has. */
export function parseConnectionString(cs) {
  const parts = {};
  for (const chunk of String(cs).split(';')) {
    const i = chunk.indexOf('=');
    if (i < 0) continue;
    parts[chunk.slice(0, i).trim().toLowerCase().replace(/\s+/g, '')] = chunk.slice(i + 1).trim();
  }
  const pick = (...keys) => keys.map((k) => parts[k]).find((v) => v !== undefined);

  const rawServer = pick('server', 'datasource', 'addr', 'address', 'networkaddress') || 'localhost';
  let host = rawServer.replace(/^tcp:/i, '');
  let port;
  let instanceName;
  if (host.includes('\\')) [host, instanceName] = host.split('\\');
  if (host.includes(',')) {
    const [h, p] = host.split(',');
    host = h;
    port = parseInt(p, 10);
  }

  const bool = (v, dflt) => (v === undefined ? dflt : /^(true|yes|1)$/i.test(String(v)));
  const integrated = /^(true|yes|sspi)$/i.test(String(pick('integratedsecurity', 'trusted_connection') ?? ''));
  if (integrated) {
    throw new Error(
      'Integrated Security is not supported by the trout runner. Supply a SQL login for the '
      + 'admin (migrations) and runtime connection strings.'
    );
  }

  const config = {
    server: host,
    options: {
      database: pick('database', 'initialcatalog') || 'master',
      encrypt: bool(pick('encrypt'), true),
      trustServerCertificate: bool(pick('trustservercertificate'), false),
      rowCollectionOnRequestCompletion: true,
      useColumnNames: true,
      connectTimeout: parseInt(pick('connecttimeout', 'connectiontimeout') ?? '15', 10) * 1000,
      requestTimeout: 120000,
      appName: pick('applicationname') || 'trout',
    },
    authentication: {
      type: 'default',
      options: {
        userName: pick('userid', 'uid', 'user', 'username'),
        password: pick('password', 'pwd'),
      },
    },
  };
  if (port) config.options.port = port;
  if (instanceName) config.options.instanceName = instanceName;
  return config;
}

function inferType(value) {
  if (value === null || value === undefined) return TYPES.NVarChar;
  if (value instanceof Date) return TYPES.DateTime2;
  if (Buffer.isBuffer(value)) return TYPES.VarBinary;
  if (typeof value === 'boolean') return TYPES.Bit;
  // Integers only bind as Int when they fit in int32. createTask defaults
  // sort_order to epoch ms (~1.7e12), which tedious rejects as an Int before the
  // query is sent. The fix lives here rather than in createTask because the default
  // is deliberate (new tasks sort after old ones, and sort_order is FLOAT so a
  // reorder is one update) and any large integer would hit the same wall. Float
  // rather than BigInt: it matches the FLOAT column, and it is exact for every
  // integer a JS number can hold exactly (up to 2^53).
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= -2147483648 && value <= 2147483647 ? TYPES.Int : TYPES.Float;
  }
  if (typeof value === 'bigint') return TYPES.BigInt;
  return TYPES.NVarChar;
}

class SqlServerConnection {
  constructor(conn) {
    this.conn = conn;
    this.lockNames = [];
    // A long-lived client (trout-mcp) needs to know when the socket has gone so
    // it can reconnect rather than fail every call after the first drop.
    this.broken = false;
    conn.on('end', () => { this.broken = true; });
    conn.on('error', () => { this.broken = true; });
  }

  /**
   * A SELECT that takes an update lock on the rows it reads, held to the end of
   * the transaction. The row-lock syntax is the one piece of locking the
   * repository needs, and it differs by dialect (T-SQL table hints here,
   * FOR UPDATE in Postgres), so it is built here. Arguments are SQL fragments
   * written by the repository, never values: values stay in @params.
   *
   * `range` adds HOLDLOCK, which locks the range the lookup scanned rather than
   * only the rows it found - the difference between "this row is mine to update"
   * and "nobody else may insert the row I just failed to find". It costs
   * concurrency, so it is asked for by the one caller whose correctness turns on
   * it (opening a release under a label that does not exist yet).
   */
  lockedSelect(columns, table, where, { range = false } = {}) {
    const hints = range ? 'UPDLOCK, HOLDLOCK, ROWLOCK' : 'UPDLOCK, ROWLOCK';
    return `SELECT ${columns} FROM ${table} WITH (${hints}) WHERE ${where}`;
  }

  /** Rows for a query written with @named parameters. */
  query(sql, params = {}) {
    return new Promise((resolve, reject) => {
      const rows = [];
      const request = new Request(sql, (err) => (err ? reject(err) : resolve(rows)));
      for (const [key, raw] of Object.entries(params)) {
        const spec = raw && typeof raw === 'object' && 'value' in raw && !(raw instanceof Date) && !Buffer.isBuffer(raw)
          ? raw
          : { value: raw };
        request.addParameter(key, spec.type ?? inferType(spec.value), spec.value ?? null, spec.options);
      }
      request.on('row', (columns) => {
        const row = {};
        for (const [col, cell] of Object.entries(columns)) row[col] = cell.value;
        rows.push(row);
      });
      this.conn.execSql(request);
    });
  }

  async queryOne(sql, params) {
    const rows = await this.query(sql, params);
    return rows[0] ?? null;
  }

  async exec(sql, params) {
    await this.query(sql, params);
  }

  /**
   * Run raw DDL. GO is a client-side batch separator, not a server keyword, so
   * splitting on it belongs here rather than in the runner.
   */
  async batch(sql) {
    const batches = sql
      .split(/^[ \t]*GO[ \t]*(?:--.*)?$/gim)
      .map((b) => b.trim())
      .filter((b) => b.length > 0);
    for (const b of batches) {
      await new Promise((resolve, reject) => {
        this.conn.execSqlBatch(new Request(b, (err) => (err ? reject(err) : resolve())));
      });
    }
    return batches.length;
  }

  async transaction(fn) {
    await new Promise((res, rej) => this.conn.beginTransaction((e) => (e ? rej(e) : res())));
    try {
      const result = await fn(this);
      await new Promise((res, rej) => this.conn.commitTransaction((e) => (e ? rej(e) : res())));
      return result;
    } catch (err) {
      await new Promise((res) => this.conn.rollbackTransaction(() => res()));
      throw err;
    }
  }

  /**
   * Session-scoped sp_getapplock, so the lock spans every migration transaction
   * in the run and two inits cannot race.
   */
  async acquireLock(resource, timeoutMs = 60000) {
    const row = await this.queryOne(
      'DECLARE @rc INT; EXEC @rc = sp_getapplock @Resource = @res, @LockMode = \'Exclusive\','
      + ' @LockOwner = \'Session\', @LockTimeout = @timeout; SELECT @rc AS rc;',
      { res: resource, timeout: timeoutMs }
    );
    const rc = row ? Number(row.rc) : -999;
    if (rc < 0) {
      throw new Error(
        `Could not take the trout migration lock (sp_getapplock returned ${rc}). `
        + 'Another migration is probably running. Nothing has been changed.'
      );
    }
    this.lockNames.push(resource);
  }

  async releaseLock(resource) {
    await this.exec(
      'EXEC sp_releaseapplock @Resource = @res, @LockOwner = \'Session\';',
      { res: resource }
    );
    this.lockNames = this.lockNames.filter((n) => n !== resource);
  }

  async close() {
    // Already gone: there is no 'end' still to come, so waiting for one would hang.
    if (this.broken) return;
    for (const n of [...this.lockNames]) {
      try { await this.releaseLock(n); } catch { /* the session is going away anyway */ }
    }
    await new Promise((resolve) => {
      this.conn.on('end', resolve);
      this.conn.close();
    });
  }
}

export async function connect(connectionString) {
  const config = parseConnectionString(connectionString);
  const conn = new Connection(config);
  await new Promise((resolve, reject) => {
    conn.on('connect', (err) => (err ? reject(err) : resolve()));
    conn.connect();
  });
  return new SqlServerConnection(conn);
}

export const utcNow = () => new Date();
