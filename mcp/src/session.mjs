// One database session for the lifetime of the MCP server.
//
// tedious runs one request at a time per connection, and Claude Code may issue
// tool calls concurrently, so every call goes through a queue. The connection is
// opened lazily, reopened after a drop, and on each open the server does what the
// spec asks of every client on startup: resolve its app, check itself against
// trout_meta, and write its heartbeat to trout_app_clients.

import { getDialect } from '../../lib/dialects/index.mjs';
import { assertUsable } from '../../lib/config.mjs';
import { TroutRepository, TroutRefusal } from '../../lib/repo.mjs';
import { pipelineFor } from '../../lib/releases.mjs';

export class Session {
  /**
   * @param {object|null} config  plugin config, or null when there is none yet
   * @param {{configError?:string, log?:(msg:string)=>void}} [opts]
   */
  constructor(config, { configError = null, log = () => {} } = {}) {
    this.config = config;
    this.configError = configError;
    this.log = log;
    this.conn = null;
    this.repo = null;
    this.skew = null;
    this.queue = Promise.resolve();
  }

  get boardSlug() {
    return this.config?.boardSlug || 'default';
  }

  /**
   * This project's deploy pipeline, in order. It decides the pipeline_rank a
   * release environment is written with, which is how "furthest environment
   * reached" is worked out later by anything that reads the badge.
   */
  get pipeline() {
    return pipelineFor(this.config);
  }

  /** Run fn(repo) after every call queued before it. */
  run(fn) {
    const next = this.queue.then(() => this.#runNow(fn));
    this.queue = next.catch(() => {});
    return next;
  }

  /**
   * Run fn(repo) only if the database will accept writes from this build. The
   * check is repeated on every write rather than cached from startup: the
   * database is the authority, and min_client_version can be raised while a
   * session is open.
   */
  write(fn) {
    return this.run(async (repo) => {
      this.skew = await repo.checkSkew();
      if (!this.skew.writable) throw new TroutRefusal(this.skew.message);
      return fn(repo);
    });
  }

  async #runNow(fn) {
    const repo = await this.#ready();
    try {
      return await fn(repo);
    } catch (err) {
      if (this.conn?.broken) await this.#drop();
      throw err;
    }
  }

  async #ready() {
    if (this.configError) throw new TroutRefusal(this.configError);
    if (this.repo && !this.conn.broken) return this.repo;
    if (this.conn) await this.#drop();

    assertUsable(this.config);
    const dialect = getDialect(this.config.dialect || 'sqlserver');
    const conn = await dialect.connect(this.config.connectionString);
    try {
      const repo = new TroutRepository(conn);
      this.skew = await repo.checkSkew();
      if (!this.skew.meta) throw new TroutRefusal(this.skew.message);

      const app = await repo.findApp(this.config.appSlug);
      if (!app) {
        throw new TroutRefusal(
          `App "${this.config.appSlug}" is not registered in this database. Run /trout:init.`
        );
      }
      repo.appId = app.app_id;
      repo.appSlug = app.slug;

      // The heartbeat is written even when the skew check refuses task writes:
      // it is how /trout:status finds the deployments that are behind.
      await repo.heartbeat({
        deploymentLabel: this.config.deploymentLabel || 'local',
        clientKind: 'agent',
      });
      if (this.skew.message) this.log(this.skew.message);
      this.log(`connected: app ${app.slug}, default board ${this.boardSlug}`);

      this.conn = conn;
      this.repo = repo;
      return repo;
    } catch (err) {
      await conn.close().catch(() => {});
      throw err;
    }
  }

  async #drop() {
    const conn = this.conn;
    this.conn = null;
    this.repo = null;
    if (conn) await conn.close().catch(() => {});
  }

  async close() {
    await this.queue;
    await this.#drop();
  }
}
