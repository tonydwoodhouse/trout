// The repository. Every query in the Node half of trout lives here, parameterised,
// never concatenated - and every one of them is scoped by app_id in this layer
// rather than by trusting the caller. The agent cannot write to another app's rows
// because the SQL it reaches does not offer the option.

import { newId, isId } from './ids.mjs';
import {
  PLUGIN_VERSION, EXPECTED_SCHEMA_VERSION, STATUSES, PRIORITIES, LINK_ALIASES, LINK_INVERSE,
} from './version.mjs';
import { assessSkew } from './skew.mjs';
import { readMeta } from './migrate.mjs';
import {
  DEFAULT_PIPELINE, DEPLOYED, ENVIRONMENT_STATUSES, environmentRank, extractTaskKeys,
} from './releases.mjs';

export class TroutRepository {
  /**
   * @param {object} conn  an open dialect connection
   * @param {{appId?:string, appSlug?:string}} scope
   */
  constructor(conn, scope = {}) {
    this.conn = conn;
    this.appId = scope.appId ?? null;
    this.appSlug = scope.appSlug ?? null;
  }

  requireApp() {
    if (!this.appId) throw new Error('This repository is not scoped to an app. Run /trout:init.');
    return this.appId;
  }

  // ------------------------------------------------------------- schema state --

  async meta() {
    return readMeta(this.conn);
  }

  /**
   * The startup check every client makes against the database, which is the
   * authority. Returns { level, writable, message } - refuse below
   * min_client_version, warn below schema_version, otherwise ok.
   */
  async checkSkew() {
    const meta = await this.meta();
    if (!meta) {
      return {
        level: 'refuse',
        writable: false,
        message: 'This database has no trout schema. Run /trout:init.',
        meta: null,
      };
    }
    return {
      ...assessSkew(meta, {
        pluginVersion: PLUGIN_VERSION,
        schemaVersion: EXPECTED_SCHEMA_VERSION,
      }),
      meta,
    };
  }

  async assertWritable() {
    const skew = await this.checkSkew();
    if (!skew.writable) throw new Error(skew.message);
    return skew;
  }

  // ---------------------------------------------------------------- registry --

  async findApp(slug) {
    return this.conn.queryOne(
      'SELECT app_id, slug, name, plugin_version, created_at, last_seen_at '
      + 'FROM trout_apps WHERE slug = @slug',
      { slug }
    );
  }

  /**
   * Register an app, or refresh the row for one already there. The slug is chosen
   * by a human and committed to config: a generated id would fragment reporting
   * across environments.
   */
  async upsertApp({ slug, name }) {
    const existing = await this.findApp(slug);
    const now = new Date();
    if (existing) {
      await this.conn.exec(
        'UPDATE trout_apps SET name = @name, plugin_version = @version, last_seen_at = @now '
        + 'WHERE app_id = @appId',
        { name: name || existing.name, version: PLUGIN_VERSION, now, appId: existing.app_id }
      );
      this.appId = existing.app_id;
      this.appSlug = slug;
      return { ...existing, name: name || existing.name, created: false };
    }
    const appId = newId();
    await this.conn.exec(
      'INSERT INTO trout_apps (app_id, slug, name, plugin_version, created_at, last_seen_at) '
      + 'VALUES (@appId, @slug, @name, @version, @now, @now)',
      { appId, slug, name: name || slug, version: PLUGIN_VERSION, now }
    );
    this.appId = appId;
    this.appSlug = slug;
    return { app_id: appId, slug, name: name || slug, created: true };
  }

  async findBoard(slug) {
    return this.conn.queryOne(
      'SELECT board_id, app_id, slug, name, key_prefix, next_key_seq, visibility_policy '
      + 'FROM trout_boards WHERE app_id = @appId AND slug = @slug AND deleted_at IS NULL',
      { appId: this.requireApp(), slug }
    );
  }

  /**
   * One board per app at launch. Boards stay first-class so a second board is a
   * row, not a migration.
   */
  async ensureBoard({ slug, name, keyPrefix }) {
    const existing = await this.findBoard(slug);
    if (existing) return { ...existing, created: false };
    const now = new Date();
    const boardId = newId();
    await this.conn.exec(
      'INSERT INTO trout_boards (board_id, app_id, slug, name, key_prefix, next_key_seq, '
      + 'sort_order, created_at, updated_at) '
      + 'VALUES (@boardId, @appId, @slug, @name, @prefix, 1, 1000, @now, @now)',
      {
        boardId,
        appId: this.requireApp(),
        slug,
        name: name || slug,
        prefix: (keyPrefix || slug.slice(0, 4)).toUpperCase(),
        now,
      }
    );
    return {
      board_id: boardId,
      app_id: this.appId,
      slug,
      name: name || slug,
      key_prefix: (keyPrefix || slug.slice(0, 4)).toUpperCase(),
      next_key_seq: 1,
      created: true,
    };
  }

  /**
   * Mint the next readable key for a board - ACME-142. Unique per board, and the
   * string release linking matches on, so it has to be minted under a lock rather
   * than read-then-written.
   */
  async nextTaskKey(boardId, tx = null) {
    if (!tx) return this.conn.transaction((t) => this.nextTaskKey(boardId, t));
    const row = await tx.queryOne(
      tx.lockedSelect('key_prefix, next_key_seq', 'trout_boards',
        'board_id = @boardId AND app_id = @appId'),
      { boardId, appId: this.requireApp() }
    );
    if (!row) throw new Error(`No board ${boardId} in this app.`);
    await tx.exec(
      'UPDATE trout_boards SET next_key_seq = next_key_seq + 1, updated_at = @now '
      + 'WHERE board_id = @boardId AND app_id = @appId',
      { boardId, appId: this.appId, now: new Date() }
    );
    return `${row.key_prefix}-${row.next_key_seq}`;
  }

  // ----------------------------------------------------------------- fleet ----
  // One row per deployment, keyed by an explicit label from config. Machine names
  // and generated ids churn; staging and production must report independently.

  async heartbeat({ deploymentLabel, clientKind = 'agent', pluginVersion = PLUGIN_VERSION }) {
    const appId = this.requireApp();
    const now = new Date();
    const existing = await this.conn.queryOne(
      'SELECT client_id FROM trout_app_clients '
      + 'WHERE app_id = @appId AND deployment_label = @label AND client_kind = @kind',
      { appId, label: deploymentLabel, kind: clientKind }
    );
    if (existing) {
      await this.conn.exec(
        'UPDATE trout_app_clients SET plugin_version = @version, last_seen_at = @now '
        + 'WHERE client_id = @clientId',
        { version: pluginVersion, now, clientId: existing.client_id }
      );
      return existing.client_id;
    }
    const clientId = newId();
    await this.conn.exec(
      'INSERT INTO trout_app_clients (client_id, app_id, deployment_label, plugin_version, '
      + 'client_kind, first_seen_at, last_seen_at) '
      + 'VALUES (@clientId, @appId, @label, @version, @kind, @now, @now)',
      { clientId, appId, label: deploymentLabel, version: pluginVersion, kind: clientKind, now }
    );
    return clientId;
  }

  /**
   * Every deployment of every app, for /trout:status. Not scoped: this is the
   * fleet view. From schema 3, app deployments also report what they have seen
   * of their users' tokens (003_app_client_auth.sql).
   */
  async fleet({ schemaVersion = 0 } = {}) {
    const auth = schemaVersion >= 3
      ? ', c.role_claim_type, c.approver_role, c.allowlist_count, c.principal_seen_at, '
        + 'c.role_claim_seen_at, c.approver_seen_at'
      : '';
    return this.conn.query(
      'SELECT a.slug AS app_slug, a.name AS app_name, c.deployment_label, c.client_kind, '
      + `c.plugin_version, c.last_seen_at${auth} `
      + 'FROM trout_app_clients c JOIN trout_apps a ON a.app_id = c.app_id '
      + 'ORDER BY a.slug, c.client_kind, c.deployment_label'
    );
  }

  // ------------------------------------------------------------------ tasks --
  // Two invariants every method below keeps:
  //
  //   * every write to trout_tasks writes matching trout_task_events rows in the
  //     same transaction - one row per field that actually changed;
  //   * a row whose status or priority this build does not recognise is read and
  //     rendered raw, but never written: an older client leaves it alone.

  async boardBySlug(slug) {
    const board = await this.findBoard(slug);
    if (!board) throw new TroutRefusal(`There is no board "${slug}" in app ${this.appSlug ?? this.appId}.`);
    return board;
  }

  /**
   * Resolve a task reference - its readable key (ACME-142) or its 12-character id -
   * within this app. Keys are unique per board, not per app, so a key shared by
   * two boards needs the board to disambiguate.
   */
  async findTask(ref, { boardSlug = null, tx = null, lock = false } = {}) {
    const q = tx ?? this.conn;
    const appId = this.requireApp();
    const byId = isId(ref);
    const where = `t.app_id = @appId AND t.deleted_at IS NULL AND ${byId ? 't.task_id = @ref' : 't.task_key = @ref'}`
      + (boardSlug ? ' AND t.board_id = (SELECT board_id FROM trout_boards WHERE app_id = @appId AND slug = @board)' : '');
    const sql = lock
      ? q.lockedSelect(TASK_COLUMNS, 'trout_tasks t', where)
      : `SELECT ${TASK_COLUMNS} FROM trout_tasks t WHERE ${where}`;
    const rows = await q.query(sql, { appId, ref, board: boardSlug });
    if (rows.length === 0) {
      throw new TroutRefusal(
        `No task ${ref}${boardSlug ? ` on board ${boardSlug}` : ''} in this app.`, 'not_found'
      );
    }
    if (rows.length > 1) {
      throw new TroutRefusal(`${ref} exists on more than one board in this app; say which board.`, 'ambiguous');
    }
    return rows[0];
  }

  /**
   * A principal by id, email or external id, within this app. Principals are
   * upserted by the host app as people sign in, so the agent can only
   * assign someone who has used the board at least once.
   */
  async resolvePrincipal(ref) {
    const appId = this.requireApp();
    const rows = await this.conn.query(
      'SELECT principal_id, auth_scheme, external_id, display_name, email FROM trout_principals '
      + 'WHERE app_id = @appId AND (principal_id = @ref OR LOWER(email) = LOWER(@ref) OR external_id = @ref)',
      { appId, ref }
    );
    if (rows.length === 0) {
      throw new TroutRefusal(
        `No person "${ref}" in this app. People appear here once they have signed in to the board.`
      );
    }
    if (rows.length > 1) {
      throw new TroutRefusal(
        `"${ref}" matches ${rows.length} people: `
        + `${rows.map((r) => `${r.display_name} (${r.principal_id}, ${r.auth_scheme})`).join('; ')}. `
        + 'Pass the principal id.'
      );
    }
    return rows[0];
  }

  /**
   * @param {{boardSlug?:string, statuses?:string[], assigneeId?:string|null,
   *          unassigned?:boolean, label?:string, updatedSince?:Date, limit?:number}} filter
   */
  async listTasks(filter = {}) {
    const appId = this.requireApp();
    const limit = Math.min(Math.max(filter.limit ?? 100, 1), 500);
    const params = { appId, limit: limit + 1 };
    const where = ['t.app_id = @appId', 't.deleted_at IS NULL'];

    if (filter.boardSlug) {
      where.push('b.slug = @board');
      params.board = filter.boardSlug;
    }
    if (filter.statuses?.length) {
      // Placeholder names are generated; the values are still parameters.
      const names = filter.statuses.map((s, i) => { params[`s${i}`] = s; return `@s${i}`; });
      where.push(`t.status IN (${names.join(', ')})`);
    }
    if (filter.unassigned) where.push('t.assignee_id IS NULL');
    else if (filter.assigneeId) {
      where.push('t.assignee_id = @assigneeId');
      params.assigneeId = filter.assigneeId;
    }
    if (filter.label) {
      where.push(
        'EXISTS (SELECT 1 FROM trout_task_labels tl JOIN trout_labels l ON l.label_id = tl.label_id '
        + 'WHERE tl.app_id = @appId AND tl.task_id = t.task_id AND tl.deleted_at IS NULL '
        + 'AND l.deleted_at IS NULL AND l.name = @label)'
      );
      params.label = filter.label;
    }
    if (filter.updatedSince) {
      where.push('t.updated_at > @since');
      params.since = filter.updatedSince;
    }

    const rows = await this.conn.query(
      'SELECT t.task_id, t.task_key, b.slug AS board_slug, t.title, t.status, t.priority, '
      + 't.assignee_id, p.display_name AS assignee_name, t.due_at, t.sort_order, '
      + 't.created_at, t.updated_at '
      + 'FROM trout_tasks t '
      + 'JOIN trout_boards b ON b.board_id = t.board_id AND b.app_id = t.app_id '
      + 'LEFT JOIN trout_principals p ON p.principal_id = t.assignee_id AND p.app_id = t.app_id '
      + `WHERE ${where.join(' AND ')} `
      + 'ORDER BY b.slug, t.sort_order, t.task_key '
      + 'OFFSET 0 ROWS FETCH NEXT @limit ROWS ONLY',
      params
    );
    const truncated = rows.length > limit;
    const tasks = rows.slice(0, limit);
    const ids = tasks.map((t) => t.task_id);
    const labels = await this.labelsFor(ids);
    // Derived, never stored: the furthest environment any release containing the
    // task has reached. Only on tasks that have shipped, so a board nobody has
    // released from reads exactly as it did before.
    const deployed = await this.deploymentsFor(ids);
    for (const t of tasks) {
      t.labels = labels.get(t.task_id) ?? [];
      const dep = deployed.get(t.task_id);
      if (dep) t.deployment = dep;
    }
    return { tasks, truncated };
  }

  /** Live `blocks` links pointing at each task id, in one query: what is holding it up. */
  async blockersFor(taskIds, q = this.conn) {
    const out = new Map();
    if (taskIds.length === 0) return out;
    const params = { appId: this.requireApp() };
    const names = taskIds.map((id, i) => { params[`t${i}`] = id; return `@t${i}`; });
    const rows = await q.query(
      'SELECT l.related_task_id, t.task_key, t.status, t.title FROM trout_task_links l '
      + 'JOIN trout_tasks t ON t.task_id = l.task_id AND t.app_id = l.app_id AND t.deleted_at IS NULL '
      + "WHERE l.app_id = @appId AND l.link_type = 'blocks' AND l.deleted_at IS NULL "
      + `AND l.related_task_id IN (${names.join(', ')}) `
      + 'ORDER BY t.task_key',
      params
    );
    for (const r of rows) {
      if (!out.has(r.related_task_id)) out.set(r.related_task_id, []);
      out.get(r.related_task_id).push({ task_key: r.task_key, status: r.status, title: r.title });
    }
    return out;
  }

  /** Active label names per task id, in one query. */
  async labelsFor(taskIds, q = this.conn) {
    const out = new Map();
    if (taskIds.length === 0) return out;
    const params = { appId: this.requireApp() };
    const names = taskIds.map((id, i) => { params[`t${i}`] = id; return `@t${i}`; });
    const rows = await q.query(
      'SELECT tl.task_id, l.name FROM trout_task_labels tl '
      + 'JOIN trout_labels l ON l.label_id = tl.label_id AND l.app_id = tl.app_id '
      + `WHERE tl.app_id = @appId AND tl.deleted_at IS NULL AND l.deleted_at IS NULL AND tl.task_id IN (${names.join(', ')}) `
      + 'ORDER BY l.name',
      params
    );
    for (const r of rows) {
      if (!out.has(r.task_id)) out.set(r.task_id, []);
      out.get(r.task_id).push(r.name);
    }
    return out;
  }

  /** A task with its labels, links, comments, events and attachment metadata (never bytes). */
  async getTask(ref, { boardSlug = null } = {}) {
    const appId = this.requireApp();
    const task = await this.findTask(ref, { boardSlug });
    const p = { appId, taskId: task.task_id };

    // Sequential on purpose: one connection runs one request at a time.
    const board = await this.conn.queryOne(
      'SELECT slug, name FROM trout_boards WHERE app_id = @appId AND board_id = @boardId',
      { appId, boardId: task.board_id }
    );
    const people = await this.conn.query(
      'SELECT principal_id, display_name, email FROM trout_principals '
      + 'WHERE app_id = @appId AND principal_id IN (@a, @r)',
      { appId, a: task.assignee_id, r: task.reporter_id }
    );
    const labels = await this.labelsFor([task.task_id]);
    const comments = await this.conn.query(
      'SELECT c.comment_id, c.parent_comment_id, c.actor_type, c.author_principal_id, '
      + 'p.display_name AS author_name, c.body, c.created_at '
      + 'FROM trout_comments c LEFT JOIN trout_principals p '
      + '  ON p.principal_id = c.author_principal_id AND p.app_id = c.app_id '
      + 'WHERE c.app_id = @appId AND c.task_id = @taskId AND c.deleted_at IS NULL '
      + 'ORDER BY c.created_at, c.comment_id',
      p
    );
    const events = await this.listEvents(task.task_id);
    const attachments = await this.conn.query(
      'SELECT attachment_id, filename, content_type, size_bytes, storage_kind, uploaded_by, uploaded_at '
      + 'FROM trout_attachments WHERE app_id = @appId AND task_id = @taskId AND deleted_at IS NULL '
      + 'ORDER BY uploaded_at',
      p
    );
    // Both directions of one row, and the deleted task at the other end of one
    // dropped: a link to a task nobody can open any more is not a relationship,
    // it is a dangling key. The link row is left alone - unlinking is the
    // deliberate act, and deleting a task is not it.
    const linkRows = await this.conn.query(
      "SELECT l.link_type, 'outgoing' AS direction, r.task_key AS related_key, r.title AS related_title, "
      + 'r.status AS related_status '
      + 'FROM trout_task_links l JOIN trout_tasks r ON r.task_id = l.related_task_id AND r.app_id = l.app_id '
      + 'WHERE l.app_id = @appId AND l.task_id = @taskId AND l.deleted_at IS NULL AND r.deleted_at IS NULL '
      + 'UNION ALL '
      + "SELECT l.link_type, 'incoming' AS direction, r.task_key AS related_key, r.title AS related_title, "
      + 'r.status AS related_status '
      + 'FROM trout_task_links l JOIN trout_tasks r ON r.task_id = l.task_id AND r.app_id = l.app_id '
      + 'WHERE l.app_id = @appId AND l.related_task_id = @taskId AND l.deleted_at IS NULL AND r.deleted_at IS NULL',
      p
    );
    // `relation` is the link as this task says it: the stored type read from the
    // outgoing end, its inverse from the incoming one. A reader should not have
    // to pair a type with a direction to find out that ACME-2 duplicates this task.
    const links = linkRows.map((l) => ({
      ...l,
      relation: l.direction === 'outgoing' ? l.link_type : LINK_INVERSE[l.link_type] ?? l.link_type,
    }));
    const releases = await this.releasesForTask(task.task_id);
    const deployment = (await this.deploymentsFor([task.task_id])).get(task.task_id) ?? null;

    const person = (id) => people.find((x) => x.principal_id === id) ?? null;
    return {
      ...task,
      board_slug: board?.slug ?? null,
      assignee: task.assignee_id ? person(task.assignee_id) ?? { principal_id: task.assignee_id } : null,
      reporter: task.reporter_id ? person(task.reporter_id) ?? { principal_id: task.reporter_id } : null,
      custom_fields: parseJson(task.custom_fields),
      labels: labels.get(task.task_id) ?? [],
      links,
      comments,
      events,
      attachments,
      releases,
      // The badge, derived here as the board derives it: the furthest environment
      // reached by any release containing this task.
      deployment,
    };
  }

  async createTask({
    boardId, title, description = null, status = 'needs_triage', priority = 'none',
    assigneeId = null, reporterId = null, sortOrder = null, dueAt = null, labels = [],
    customFields = null, actorType = 'agent', actorPrincipalId = null, createdAt = null,
  }) {
    const appId = this.requireApp();
    if (!title || !String(title).trim()) throw new TroutRefusal('A task needs a title.');
    const taskId = newId();
    const now = createdAt ?? new Date();
    // Epoch ms overflows int32; see inferType in dialects/sqlserver.mjs.
    const order = sortOrder ?? now.getTime();

    return this.conn.transaction(async (tx) => {
      // Minted inside the same transaction, so a failed insert does not burn a key.
      const taskKey = await this.nextTaskKey(boardId, tx);
      await tx.exec(
        'INSERT INTO trout_tasks (task_id, app_id, board_id, task_key, title, description, '
        + 'status, priority, assignee_id, reporter_id, due_at, sort_order, custom_fields, '
        + 'created_at, updated_at) '
        + 'VALUES (@taskId, @appId, @boardId, @taskKey, @title, @description, @status, '
        + '@priority, @assigneeId, @reporterId, @dueAt, @sortOrder, @customFields, @now, @now)',
        {
          taskId, appId, boardId, taskKey, title, description, status, priority,
          assigneeId, reporterId, dueAt, sortOrder: order,
          customFields: customFields == null ? null : JSON.stringify(customFields), now,
        }
      );
      const event = eventWriter(tx, { appId, taskId, actorType, actorPrincipalId, now });
      await event('created', null, status);
      for (const name of dedupe(labels)) {
        await this.attachLabel(tx, { boardId, taskId, name, now });
        await event('label', null, name);
      }
      return { task_id: taskId, task_key: taskKey, status, priority, title };
    });
  }

  /**
   * Change agent-owned fields. Status is not one of them here: it moves through
   * moveTask, which keeps started_at / completed_at and the approval rule in one
   * place.
   *
   * @param {string} ref
   * @param {{title?:string, description?:string|null, priority?:string,
   *          assigneeId?:string|null, dueAt?:Date|null, customFields?:object|null,
   *          addLabels?:string[], removeLabels?:string[]}} patch  undefined = leave alone
   */
  async updateTask(ref, patch, { boardSlug = null, actorType = 'agent', actorPrincipalId = null } = {}) {
    const appId = this.requireApp();
    if (patch.priority !== undefined && !PRIORITIES.includes(patch.priority)) {
      throw new TroutRefusal(`Unknown priority "${patch.priority}". Use one of ${PRIORITIES.join(', ')}.`);
    }
    if (patch.title !== undefined && !String(patch.title ?? '').trim()) {
      throw new TroutRefusal('A task title cannot be empty.');
    }

    return this.conn.transaction(async (tx) => {
      const task = await this.findTask(ref, { boardSlug, tx, lock: true });
      assertRecognised(task);
      const now = new Date();
      const event = eventWriter(tx, { appId, taskId: task.task_id, actorType, actorPrincipalId, now });
      const sets = [];
      const params = { appId, taskId: task.task_id, now };
      const changed = [];

      const scalar = (field, column, next, encode = (v) => v) => {
        if (next === undefined) return;
        const before = task[column];
        if (sameValue(before, next, column)) return;
        sets.push(`${column} = @${column}`);
        params[column] = encode(next);
        changed.push({ field, old: before, new: next });
      };
      scalar('title', 'title', patch.title);
      scalar('description', 'description', patch.description);
      scalar('priority', 'priority', patch.priority);
      scalar('assignee', 'assignee_id', patch.assigneeId);
      scalar('due_at', 'due_at', patch.dueAt);
      if (patch.customFields !== undefined) {
        const next = patch.customFields == null ? null : JSON.stringify(patch.customFields);
        if (next !== (task.custom_fields ?? null)) {
          sets.push('custom_fields = @custom_fields');
          params.custom_fields = next;
          changed.push({ field: 'custom_fields', old: task.custom_fields, new: next });
        }
      }

      const active = new Set((await this.labelsFor([task.task_id], tx)).get(task.task_id) ?? []);
      const lower = (s) => s.toLowerCase();
      for (const name of dedupe(patch.addLabels ?? [])) {
        if ([...active].some((a) => lower(a) === lower(name))) continue;
        await this.attachLabel(tx, { boardId: task.board_id, taskId: task.task_id, name, now });
        changed.push({ field: 'label', old: null, new: name });
      }
      for (const name of dedupe(patch.removeLabels ?? [])) {
        const current = [...active].find((a) => lower(a) === lower(name));
        if (!current) continue;
        await this.detachLabel(tx, { boardId: task.board_id, taskId: task.task_id, name: current, now });
        changed.push({ field: 'label', old: current, new: null });
      }

      if (changed.length === 0) return { task_key: task.task_key, changed: [] };

      await tx.exec(
        `UPDATE trout_tasks SET ${[...sets, 'updated_at = @now'].join(', ')} `
        + 'WHERE app_id = @appId AND task_id = @taskId',
        params
      );
      for (const c of changed) await event(c.field, c.old, c.new);
      return { task_key: task.task_key, changed: changed.map((c) => c.field) };
    });
  }

  /**
   * Change status, position within the column, or both.
   *
   * Two moves the agent never makes of its own accord:
   *   * into `done` - normally reached by a privileged person approving a task in
   *     in_review; the agent does not mark its own homework;
   *   * out of `done` or `cancelled` - reopening is normally a privileged human action.
   * It makes them only on an explicit instruction from a person, passed as
   * `instruction` (who asked, and what they said). The instruction is recorded as
   * an agent comment in the same transaction, so the board shows why it happened.
   * The agent can cancel without one: dead work shouldn't wait, and test tasks
   * filed from a developer machine get cancelled at triage.
   *
   * @param {{status?:string, position?:'top'|'bottom', before?:string, after?:string,
   *          instruction?:string}} move
   */
  async moveTask(ref, move, { boardSlug = null, actorType = 'agent', actorPrincipalId = null } = {}) {
    const appId = this.requireApp();
    const anchors = ['position', 'before', 'after'].filter((k) => move[k] != null);
    if (anchors.length > 1) throw new TroutRefusal('Give one of position, before or after, not several.');
    if (move.status !== undefined && !STATUSES.includes(move.status)) {
      throw new TroutRefusal(`Unknown status "${move.status}". Use one of ${STATUSES.join(', ')}.`);
    }

    return this.conn.transaction(async (tx) => {
      const task = await this.findTask(ref, { boardSlug, tx, lock: true });
      assertRecognised(task);
      const target = move.status ?? task.status;

      const instruction = move.instruction?.trim() || null;
      const guarded = actorType === 'agent' && target !== task.status
        && (target === 'done' || CLOSED.includes(task.status));
      if (guarded && !instruction) {
        throw new TroutRefusal(target === 'done'
          ? `${task.task_key} cannot be moved to done by the agent of its own accord. Done is normally `
            + 'reached when a privileged person approves it on the board: move it to in_review and say '
            + 'what to check in a comment. If a person explicitly told you to mark it done, pass their '
            + 'instruction (who asked, and what they said).'
          : `${task.task_key} is ${task.status}. Reopening is normally a privileged human action on the `
            + 'board: comment on the task to ask for it. If a person explicitly told you to reopen it, '
            + 'pass their instruction (who asked, and what they said).');
      }

      const order = await this.sortOrderFor(tx, task, target, move);
      const now = new Date();
      const sets = [];
      const params = { appId, taskId: task.task_id, now };
      const changed = [];

      if (target !== task.status) {
        sets.push('status = @status');
        params.status = target;
        changed.push({ field: 'status', old: task.status, new: target });
        if (target === 'in_progress' && !task.started_at) sets.push('started_at = @now');
        if (CLOSED.includes(target)) sets.push('completed_at = @now');
        else if (CLOSED.includes(task.status)) sets.push('completed_at = NULL');
      }
      if (order !== null && order !== Number(task.sort_order)) {
        sets.push('sort_order = @sortOrder');
        params.sortOrder = order;
        changed.push({ field: 'sort_order', old: task.sort_order, new: order });
      }
      if (changed.length === 0) return { task_key: task.task_key, status: task.status, changed: [] };

      await tx.exec(
        `UPDATE trout_tasks SET ${[...sets, 'updated_at = @now'].join(', ')} `
        + 'WHERE app_id = @appId AND task_id = @taskId',
        params
      );
      const event = eventWriter(tx, { appId, taskId: task.task_id, actorType, actorPrincipalId, now });
      for (const c of changed) await event(c.field, c.old, c.new);
      let commentId = null;
      if (guarded) {
        commentId = newId();
        await tx.exec(
          'INSERT INTO trout_comments (comment_id, app_id, task_id, author_principal_id, actor_type, '
          + 'body, created_at, updated_at) '
          + 'VALUES (@commentId, @appId, @taskId, @author, @actorType, @body, @now, @now)',
          {
            commentId, appId, taskId: task.task_id, author: actorPrincipalId, actorType, now,
            body: `Moved from ${task.status} to ${target} on instruction: ${instruction}`,
          }
        );
        await event('comment', null, commentId);
      }
      return {
        task_key: task.task_key,
        status: target,
        ...(commentId ? { instruction_comment_id: commentId } : {}),
        sort_order: order ?? Number(task.sort_order),
        changed: changed.map((c) => c.field),
      };
    });
  }

  /**
   * The sort_order a move lands on, or null to leave it. Float, so a reorder is
   * one update: the midpoint of the neighbours, never a renumber.
   */
  async sortOrderFor(tx, task, status, { position, before, after }) {
    if (position == null && before == null && after == null) return null;
    const scope = 'app_id = @appId AND board_id = @boardId AND status = @status AND deleted_at IS NULL '
      + 'AND task_id <> @taskId';
    const p = { appId: this.appId, boardId: task.board_id, status, taskId: task.task_id };
    const GAP = 1024;

    if (position === 'top' || position === 'bottom') {
      const row = await tx.queryOne(
        `SELECT MIN(sort_order) AS lo, MAX(sort_order) AS hi FROM trout_tasks WHERE ${scope}`, p
      );
      if (row?.lo == null) return Number(task.sort_order);
      return position === 'top' ? Number(row.lo) - GAP : Number(row.hi) + GAP;
    }
    if (position != null) throw new TroutRefusal(`Unknown position "${position}". Use top or bottom.`);

    const anchorRef = before ?? after;
    const anchor = await this.findTask(anchorRef, { tx });
    if (anchor.task_id === task.task_id) throw new TroutRefusal('A task cannot be placed next to itself.');
    if (anchor.board_id !== task.board_id || anchor.status !== status) {
      throw new TroutRefusal(
        `${anchor.task_key} is in ${anchor.status}; a task can only be placed next to one in the column it lands in (${status}).`
      );
    }
    const a = Number(anchor.sort_order);
    const neighbour = await tx.queryOne(
      before != null
        ? `SELECT MAX(sort_order) AS v FROM trout_tasks WHERE ${scope} AND sort_order < @a`
        : `SELECT MIN(sort_order) AS v FROM trout_tasks WHERE ${scope} AND sort_order > @a`,
      { ...p, a }
    );
    if (neighbour?.v == null) return before != null ? a - GAP : a + GAP;
    return (a + Number(neighbour.v)) / 2;
  }

  /**
   * A comment, and the matching event so the triage feed sees it. The task row is
   * not touched: updated_at tracks changes to the task itself, and a comment on a
   * row this build cannot read is still allowed.
   */
  async addComment(ref, body, {
    boardSlug = null, parentCommentId = null, actorType = 'agent', authorPrincipalId = null,
  } = {}) {
    const appId = this.requireApp();
    if (!body || !String(body).trim()) throw new TroutRefusal('A comment needs a body.');
    const task = await this.findTask(ref, { boardSlug });
    if (parentCommentId) {
      const parent = await this.conn.queryOne(
        'SELECT comment_id FROM trout_comments WHERE app_id = @appId AND task_id = @taskId '
        + 'AND comment_id = @parent AND deleted_at IS NULL',
        { appId, taskId: task.task_id, parent: parentCommentId }
      );
      if (!parent) throw new TroutRefusal(`No comment ${parentCommentId} on ${task.task_key} to reply to.`);
    }
    const commentId = newId();
    const now = new Date();
    await this.conn.transaction(async (tx) => {
      await tx.exec(
        'INSERT INTO trout_comments (comment_id, app_id, task_id, author_principal_id, actor_type, '
        + 'body, parent_comment_id, created_at, updated_at) '
        + 'VALUES (@commentId, @appId, @taskId, @author, @actorType, @body, @parent, @now, @now)',
        {
          commentId, appId, taskId: task.task_id, author: authorPrincipalId, actorType, body,
          parent: parentCommentId, now,
        }
      );
      await eventWriter(tx, {
        appId, taskId: task.task_id, actorType, actorPrincipalId: authorPrincipalId, now,
      })('comment', null, commentId);
    });
    return { comment_id: commentId, task_key: task.task_key, created_at: now };
  }

  // ---------------------------------------------------------------- labels --
  // Per-board vocabulary. The agent owns labels, so naming a new one creates it.
  // Removal is a soft delete on the join row (002): the runtime login has no DELETE.

  async attachLabel(tx, { boardId, taskId, name, now }) {
    const appId = this.requireApp();
    let label = await tx.queryOne(
      'SELECT label_id FROM trout_labels WHERE app_id = @appId AND board_id = @boardId '
      + 'AND LOWER(name) = LOWER(@name) AND deleted_at IS NULL',
      { appId, boardId, name }
    );
    if (!label) {
      label = { label_id: newId() };
      await tx.exec(
        'INSERT INTO trout_labels (label_id, app_id, board_id, name, created_at) '
        + 'VALUES (@labelId, @appId, @boardId, @name, @now)',
        { labelId: label.label_id, appId, boardId, name, now }
      );
    }
    const link = await tx.queryOne(
      'SELECT deleted_at FROM trout_task_labels WHERE app_id = @appId AND task_id = @taskId AND label_id = @labelId',
      { appId, taskId, labelId: label.label_id }
    );
    if (!link) {
      await tx.exec(
        'INSERT INTO trout_task_labels (task_id, label_id, app_id, created_at) '
        + 'VALUES (@taskId, @labelId, @appId, @now)',
        { taskId, labelId: label.label_id, appId, now }
      );
    } else if (link.deleted_at) {
      await tx.exec(
        'UPDATE trout_task_labels SET deleted_at = NULL, created_at = @now '
        + 'WHERE app_id = @appId AND task_id = @taskId AND label_id = @labelId',
        { taskId, labelId: label.label_id, appId, now }
      );
    }
  }

  async detachLabel(tx, { boardId, taskId, name, now }) {
    await tx.exec(
      'UPDATE trout_task_labels SET deleted_at = @now '
      + 'WHERE app_id = @appId AND task_id = @taskId AND deleted_at IS NULL AND label_id IN ('
      + '  SELECT label_id FROM trout_labels WHERE app_id = @appId AND board_id = @boardId AND name = @name)',
      { appId: this.requireApp(), taskId, boardId, name, now }
    );
  }

  // ----------------------------------------------------------------- links --
  // Typed relationships, stored one way round only: (task_id, related_task_id,
  // link_type) is the primary key and every reader unions both directions, so
  // one row is "ACME-9 blocks ACME-4" from one end and "ACME-4 is blocked by ACME-9"
  // from the other. Naming the inverse swaps the pair rather than writing a
  // second row: two rows for one fact is how a link comes off one task and stays
  // on the other. A symmetric type (relates_to) is its own inverse, so which task
  // is which carries no meaning and the pair is stored lower task_id first - one
  // row, found by one lookup, whichever end it was asked from.
  //
  // Removing one is a soft delete (002), as a label is: the runtime login has no
  // DELETE. Re-linking the same pair clears deleted_at on the row that is
  // already there.
  //
  // Both tasks get an event, each phrased from its own side, so a link a person
  // never asked for is answerable on whichever task they are reading. The task
  // rows themselves are not touched: as with a comment, updated_at tracks changes
  // to the task, and a link is a change to the pair.

  /**
   * @param {string} fromRef  task key or id, read as "<from> <linkType> <to>"
   * @param {string} toRef    the other task
   * @param {string} linkType one of LINK_ALIASES: a canonical type, or an inverse
   * @param {{boardSlug?:string|null, remove?:boolean, actorType?:string,
   *          actorPrincipalId?:string|null}} opts
   */
  async linkTasks(fromRef, toRef, linkType, {
    boardSlug = null, remove = false, actorType = 'agent', actorPrincipalId = null,
  } = {}) {
    const appId = this.requireApp();
    const alias = LINK_ALIASES[String(linkType ?? '').trim().toLowerCase()];
    if (!alias) {
      throw new TroutRefusal(
        `Unknown link type "${linkType}". Use one of ${Object.keys(LINK_ALIASES).join(', ')}.`
      );
    }
    const [type, swap] = alias;
    const head = await this.findTask(swap ? toRef : fromRef, { boardSlug });
    const tail = await this.findTask(swap ? fromRef : toRef, { boardSlug });
    if (head.task_id === tail.task_id) {
      throw new TroutRefusal(`${head.task_key} cannot be linked to itself.`);
    }
    // A symmetric link reads the same from either end, so the pair is one fact
    // however it is asked for. Stored with the lower task_id first, which makes
    // it one row found by one lookup: mirroring instead - look for the pair, then
    // look for its reverse - has two agents linking the same pair in opposite
    // directions each holding the range lock the other is waiting on, and one of
    // them dies a deadlock victim.
    const symmetric = LINK_INVERSE[type] === type;
    const [from, to] = symmetric && head.task_id > tail.task_id ? [tail, head] : [head, tail];

    return this.conn.transaction(async (tx) => {
      // HOLDLOCK over the range the lookup scans, not just the row it finds:
      // without it two agents linking the same pair at once both find nothing
      // and the second insert dies on the primary key. Same reasoning as
      // opening a release under a label that does not exist yet. One lookup,
      // over the pair as it is stored, so every transaction takes the same lock
      // in the same order.
      const row = await tx.queryOne(
        tx.lockedSelect(
          'deleted_at',
          'trout_task_links',
          'app_id = @appId AND task_id = @a AND related_task_id = @b AND link_type = @type',
          { range: true }
        ),
        { appId, a: from.task_id, b: to.task_id, type }
      );

      const live = row && !row.deleted_at;
      const now = new Date();
      const forward = `${type} ${to.task_key}`;
      const backward = `${LINK_INVERSE[type]} ${from.task_key}`;
      const answer = (action) => ({
        from: from.task_key,
        to: to.task_key,
        link_type: type,
        inverse: LINK_INVERSE[type],
        action,
      });

      if (remove) {
        if (!live) return answer('not_linked');
        await tx.exec(
          'UPDATE trout_task_links SET deleted_at = @now '
          + 'WHERE app_id = @appId AND task_id = @a AND related_task_id = @b AND link_type = @type',
          { appId, a: from.task_id, b: to.task_id, type, now }
        );
      } else {
        if (live) return answer('already_linked');
        if (row) {
          await tx.exec(
            'UPDATE trout_task_links SET deleted_at = NULL, created_at = @now '
            + 'WHERE app_id = @appId AND task_id = @a AND related_task_id = @b AND link_type = @type',
            { appId, a: from.task_id, b: to.task_id, type, now }
          );
        } else {
          await tx.exec(
            'INSERT INTO trout_task_links (task_id, related_task_id, link_type, app_id, created_at) '
            + 'VALUES (@a, @b, @type, @appId, @now)',
            { appId, a: from.task_id, b: to.task_id, type, now }
          );
        }
      }

      const common = { appId, actorType, actorPrincipalId, now };
      const onFrom = eventWriter(tx, { ...common, taskId: from.task_id });
      const onTo = eventWriter(tx, { ...common, taskId: to.task_id });
      await onFrom('link', remove ? forward : null, remove ? null : forward);
      await onTo('link', remove ? backward : null, remove ? null : backward);
      return answer(remove ? 'unlinked' : 'linked');
    });
  }

  // -------------------------------------------------------------- releases --
  // A release is a batch of tasks, not a task, and the agent is the only thing
  // that writes one: it knows what shipped, so at deploy time it opens a release,
  // links every task whose key appears in the commits or PRs in range, and stamps
  // environment rows as the deploy progresses. That is what removes the manual
  // copying rather than merely easing it.
  //
  // Nothing here writes a task row. A task's deployment state is derived from
  // these tables at read time (deploymentsFor), never stored, so the badge on a
  // card cannot drift out of step with what actually shipped.

  /** The key_prefix of every board in this app - what a commit log is scanned for. */
  async boardPrefixes() {
    const rows = await this.conn.query(
      'SELECT DISTINCT key_prefix FROM trout_boards WHERE app_id = @appId AND deleted_at IS NULL',
      { appId: this.requireApp() }
    );
    return rows.map((r) => r.key_prefix).filter(Boolean);
  }

  /**
   * A release by its label (2026.9.3) or its id, within this app. Null when
   * there is none.
   *
   * Both columns are tried rather than guessing from the shape of the reference:
   * a label is free text, so one that happens to look like a 12-character id
   * would otherwise be looked up as an id and never found. A label match wins,
   * because a label is what a person passes.
   *
   * `range` holds the lock over the range the lookup scanned as well as the rows
   * it found, so two agents opening the same new label cannot both find nothing
   * and both insert. Only createRelease needs it: everything else is locking a
   * row it has already been told exists.
   */
  async lookupRelease(ref, { tx = null, lock = false, range = false } = {}) {
    const q = tx ?? this.conn;
    const appId = this.requireApp();
    const where = 'app_id = @appId AND deleted_at IS NULL AND (label = @ref OR release_id = @ref)';
    const sql = lock
      ? q.lockedSelect(RELEASE_COLUMNS, 'trout_releases', where, { range })
      : `SELECT ${RELEASE_COLUMNS} FROM trout_releases WHERE ${where}`;
    const rows = await q.query(sql, { appId, ref });
    return rows.find((r) => r.label === ref) ?? rows[0] ?? null;
  }

  async findRelease(ref, opts = {}) {
    const release = await this.lookupRelease(ref, opts);
    if (!release) throw new TroutRefusal(`No release "${ref}" in this app.`);
    return release;
  }

  /**
   * Open a release and link the tasks that shipped in it.
   *
   * A key that matches no task is reported rather than thrown: a commit range
   * routinely mentions a key from a branch that was never filed, or one whose
   * task has since been removed, and one stale key must not cost the whole
   * release. The caller sees exactly what was linked and what was not. A key
   * that matches a task on two boards is reported separately, because that one
   * is answerable - pass the id - and "not found" would send the agent looking
   * for a task that is right there.
   *
   * A commit range with no keys in it at all is refused, though. That is the
   * case the whole scheme exists to catch: a deploy whose commits carry no task
   * keys is work shipping invisibly, and quietly opening an empty release would
   * report it as a successful link of nothing.
   *
   * @param {{label:string, notes?:string|null, tasks?:string[], commits?:string|null,
   *          extend?:boolean, createdBy?:string|null, actorType?:string}} args
   */
  async createRelease({
    label, notes = null, tasks = [], commits = null, extend = false,
    createdBy = null, actorType = 'agent',
  }) {
    const appId = this.requireApp();
    const name = String(label ?? '').trim();
    if (!name) throw new TroutRefusal('A release needs a label, e.g. 2026.9.3.');

    const prefixes = commits ? await this.boardPrefixes() : [];
    const fromCommits = commits ? extractTaskKeys(commits, prefixes) : [];
    if (commits && fromCommits.length === 0 && (tasks ?? []).length === 0) {
      throw new TroutRefusal(
        `None of those commits names a task. Keys are matched literally, so a commit message without `
        + `${prefixes.length ? prefixes.map((p) => `${p}-123`).join(' or ') : 'a task key'} in it is invisible `
        + 'here and its work would ship with no badge on any card. Fix the commit messages, or pass the '
        + 'task keys directly if you know what shipped.'
      );
    }
    const refs = dedupe([...(tasks ?? []), ...fromCommits]);

    return this.conn.transaction(async (tx) => {
      const existing = await this.lookupRelease(name, { tx, lock: true, range: true });
      if (existing && !extend) {
        throw new TroutRefusal(
          `A release "${name}" already exists in this app (opened ${new Date(existing.created_at).toISOString()}). `
          + 'Pass extend to add these tasks to it, or use a different label.'
        );
      }
      // Extending a release that has already landed somewhere would put that
      // environment's badge on work the build never contained - the one way this
      // scheme can lie. The tasks are linked to the release, and the release is
      // what shipped, so the answer is a new release rather than a bigger one.
      if (existing && refs.length) {
        const landed = await tx.query(
          'SELECT environment FROM trout_release_environments '
          + 'WHERE app_id = @appId AND release_id = @releaseId AND status = @deployed '
          + 'ORDER BY pipeline_rank DESC, environment',
          { appId, releaseId: existing.release_id, deployed: DEPLOYED }
        );
        if (landed.length) {
          throw new TroutRefusal(
            `Release "${name}" has already been deployed to ${landed.map((e) => e.environment).join(', ')}. `
            + 'Work added now was not in that build, and would wear its badge. Open a new release for it.'
          );
        }
      }
      const now = new Date();
      const releaseId = existing?.release_id ?? newId();
      if (!existing) {
        await tx.exec(
          'INSERT INTO trout_releases (release_id, app_id, label, notes, created_by, created_at) '
          + 'VALUES (@releaseId, @appId, @label, @notes, @createdBy, @now)',
          { releaseId, appId, label: name, notes, createdBy, now }
        );
      } else if (notes != null && notes !== existing.notes) {
        await tx.exec(
          'UPDATE trout_releases SET notes = @notes WHERE app_id = @appId AND release_id = @releaseId',
          { notes, appId, releaseId }
        );
      }

      const linked = [];
      const already = [];
      const notFound = [];
      const ambiguous = [];
      for (const ref of refs) {
        let task;
        try {
          task = await this.findTask(ref, { tx });
        } catch (err) {
          if (err instanceof TroutRefusal && err.code === 'ambiguous') { ambiguous.push(ref); continue; }
          if (err instanceof TroutRefusal) { notFound.push(ref); continue; }
          throw err;
        }
        const join = await tx.queryOne(
          'SELECT task_id FROM trout_release_tasks WHERE app_id = @appId AND release_id = @releaseId AND task_id = @taskId',
          { appId, releaseId, taskId: task.task_id }
        );
        if (join) { already.push(task.task_key); continue; }
        await tx.exec(
          'INSERT INTO trout_release_tasks (release_id, task_id, app_id, created_at) '
          + 'VALUES (@releaseId, @taskId, @appId, @now)',
          { releaseId, taskId: task.task_id, appId, now }
        );
        // On the task, so its history says what shipped it and the board can show it.
        await eventWriter(tx, {
          appId, taskId: task.task_id, actorType, actorPrincipalId: createdBy, now,
        })('release', null, name);
        linked.push(task.task_key);
      }

      return {
        release_id: releaseId,
        label: name,
        created: !existing,
        linked,
        already_linked: already,
        not_found: notFound,
        // Only when there is one: an empty list on every call reads as a problem
        // the caller should look into, and this is rare enough to be news.
        ...(ambiguous.length ? { ambiguous } : {}),
      };
    });
  }

  /**
   * How far a release has got in one environment. Upserted on
   * (release_id, environment): a deploy moves through pending, deploying and
   * deployed, and the row is the current answer rather than one row per attempt.
   *
   * pipeline_rank is written here because "furthest environment reached" is an
   * ordering only this project's config knows; everything that reads the badge
   * afterwards takes the maximum and needs no environment vocabulary.
   *
   * @param {{environment:string, status?:string, deployedAt?:Date|null, rank?:number|null,
   *          pipeline?:string[]}} state
   */
  async setReleaseEnvironment(ref, {
    environment, status = DEPLOYED, deployedAt = null, rank = null, pipeline = DEFAULT_PIPELINE,
  }, { actorType = 'agent', actorPrincipalId = null } = {}) {
    const appId = this.requireApp();
    const env = String(environment ?? '').trim();
    if (!env) throw new TroutRefusal('An environment needs a name, e.g. staging.');
    if (env.length > 32) throw new TroutRefusal(`"${env}" is longer than the 32 characters an environment name can be.`);
    if (!ENVIRONMENT_STATUSES.includes(status)) {
      throw new TroutRefusal(`Unknown deployment status "${status}". Use one of ${ENVIRONMENT_STATUSES.join(', ')}.`);
    }
    const order = rank ?? environmentRank(env, pipeline);

    return this.conn.transaction(async (tx) => {
      const release = await this.findRelease(ref, { tx, lock: true });
      const now = new Date();
      const existing = await tx.queryOne(
        tx.lockedSelect('status, deployed_at', 'trout_release_environments',
          'app_id = @appId AND release_id = @releaseId AND environment = @env'),
        { appId, releaseId: release.release_id, env }
      );
      // A deploy that has landed carries when it landed. Re-stamping a row that
      // was already deployed keeps its date - the same deploy said twice is not
      // a new one - but a row that had been rolled back or had failed is coming
      // back now, so it takes today's date rather than the date of the deploy
      // that was undone. Anything short of deployed keeps whatever the last
      // successful one recorded, so a rollback does not erase the fact that it
      // was once in production.
      const wasDeployed = existing?.status === DEPLOYED;
      const landed = status === DEPLOYED
        ? deployedAt ?? (wasDeployed ? existing.deployed_at : null) ?? now
        : deployedAt ?? existing?.deployed_at ?? null;

      if (existing) {
        await tx.exec(
          'UPDATE trout_release_environments SET status = @status, pipeline_rank = @rank, '
          + 'deployed_at = @landed, updated_at = @now '
          + 'WHERE app_id = @appId AND release_id = @releaseId AND environment = @env',
          { status, rank: order, landed, now, appId, releaseId: release.release_id, env }
        );
      } else {
        await tx.exec(
          'INSERT INTO trout_release_environments (release_id, app_id, environment, status, '
          + 'pipeline_rank, deployed_at, updated_at) '
          + 'VALUES (@releaseId, @appId, @env, @status, @rank, @landed, @now)',
          { releaseId: release.release_id, appId, env, status, rank: order, landed, now }
        );
      }

      // Reaching an environment is worth a line on every task in the release -
      // it is how the task's own history says where the work got to. Leaving one
      // is worth the same line: the badge drops when a deploy is rolled back or
      // a redeploy fails, and history that only records arrivals leaves the drop
      // unexplained. Written as the removal of an environment (new_value null,
      // as for a label or an attachment), because that is what it is.
      //
      // Only on a change either way: a repeated stamp of the same state is not news.
      const arrived = status === DEPLOYED && !wasDeployed;
      const departed = status !== DEPLOYED && wasDeployed;
      const tasks = await tx.query(
        'SELECT t.task_id, t.task_key FROM trout_release_tasks rt '
        + 'JOIN trout_tasks t ON t.task_id = rt.task_id AND t.app_id = rt.app_id '
        + 'WHERE rt.app_id = @appId AND rt.release_id = @releaseId AND t.deleted_at IS NULL '
        + 'ORDER BY t.task_key',
        { appId, releaseId: release.release_id }
      );
      if (arrived || departed) {
        for (const t of tasks) {
          await eventWriter(tx, {
            appId, taskId: t.task_id, actorType, actorPrincipalId, now,
          })('deployment', arrived ? null : env, arrived ? env : null);
        }
      }

      return {
        release: release.label,
        environment: env,
        status,
        pipeline_rank: order,
        deployed_at: landed,
        task_count: tasks.length,
        tasks: tasks.map((t) => t.task_key),
      };
    });
  }

  /**
   * Releases in this app, newest first, each with its environments and the tasks
   * in it. One release by label or id when `ref` is given.
   */
  async listReleases({ ref = null, limit = 20 } = {}) {
    const appId = this.requireApp();
    const capped = Math.min(Math.max(limit ?? 20, 1), 200);
    const params = { appId, limit: capped };
    let where = 'app_id = @appId AND deleted_at IS NULL';
    if (ref) {
      where += ' AND (label = @ref OR release_id = @ref)';
      params.ref = ref;
    }
    const releases = await this.conn.query(
      `SELECT ${RELEASE_COLUMNS} FROM trout_releases WHERE ${where} `
      + 'ORDER BY created_at DESC, release_id OFFSET 0 ROWS FETCH NEXT @limit ROWS ONLY',
      params
    );
    if (releases.length === 0) return { releases: [] };

    const ids = {};
    const names = releases.map((r, i) => { ids[`r${i}`] = r.release_id; return `@r${i}`; });
    const envs = await this.conn.query(
      'SELECT release_id, environment, status, pipeline_rank, deployed_at, updated_at '
      + `FROM trout_release_environments WHERE app_id = @appId AND release_id IN (${names.join(', ')}) `
      + 'ORDER BY pipeline_rank, environment',
      { appId, ...ids }
    );
    const tasks = await this.conn.query(
      'SELECT rt.release_id, t.task_key, t.title, t.status FROM trout_release_tasks rt '
      + 'JOIN trout_tasks t ON t.task_id = rt.task_id AND t.app_id = rt.app_id '
      + `WHERE rt.app_id = @appId AND rt.release_id IN (${names.join(', ')}) AND t.deleted_at IS NULL `
      + 'ORDER BY t.task_key',
      { appId, ...ids }
    );

    const by = (rows, id) => rows.filter((row) => row.release_id === id).map(({ release_id: _, ...rest }) => rest);
    return {
      releases: releases.map((r) => ({
        ...r,
        environments: by(envs, r.release_id),
        tasks: by(tasks, r.release_id),
      })),
    };
  }

  /**
   * Environment rows whose pipeline_rank no longer matches what this project's
   * config would give them - for /trout:status to report.
   *
   * The rank is written once, when the row is written, which is what lets every
   * later reader work out "furthest" without knowing a single environment name.
   * The price is that reordering `environments`, or adding one that used to be
   * off the pipeline, leaves older rows ranked the old way. That is by design and
   * not worth rewriting history over, but it should be something a person can be
   * told rather than something they discover from a badge that looks wrong.
   *
   * @param {string[]} pipeline
   */
  async rankDrift(pipeline) {
    const rows = await this.conn.query(
      'SELECT r.label, e.environment, e.pipeline_rank FROM trout_release_environments e '
      + 'JOIN trout_releases r ON r.release_id = e.release_id AND r.app_id = e.app_id '
      + 'WHERE e.app_id = @appId AND r.deleted_at IS NULL '
      + 'ORDER BY r.created_at DESC, e.pipeline_rank',
      { appId: this.requireApp() }
    );
    return rows
      .map((row) => ({
        label: row.label,
        environment: row.environment,
        stored: Number(row.pipeline_rank),
        expected: environmentRank(row.environment, pipeline),
      }))
      // A row ranked by hand (the `rank` escape hatch) is not drift: the config
      // never named that environment, so there is nothing for it to disagree with.
      .filter((row) => row.stored !== row.expected && row.expected !== 0);
  }

  /**
   * The derived deployment state of each task: the furthest environment any
   * release containing it has actually reached. Never stored, so it cannot drift;
   * ranked by pipeline_rank, with the most recent deploy breaking a tie, which is
   * what keeps an app whose environments are all off the pipeline sensible.
   *
   * @returns {Promise<Map<string, {environment:string, deployed_at:Date|null, release_label:string}>>}
   */
  async deploymentsFor(taskIds, q = this.conn) {
    const out = new Map();
    if (taskIds.length === 0) return out;
    const params = { appId: this.requireApp(), deployed: DEPLOYED };
    const names = taskIds.map((id, i) => { params[`t${i}`] = id; return `@t${i}`; });
    const rows = await q.query(
      'SELECT x.task_id, x.environment, x.deployed_at, x.label AS release_label FROM ('
      + '  SELECT rt.task_id, e.environment, e.deployed_at, r.label, ROW_NUMBER() OVER ('
      + '    PARTITION BY rt.task_id ORDER BY e.pipeline_rank DESC, e.deployed_at DESC, e.environment) AS rn'
      + '  FROM trout_release_tasks rt'
      + '  JOIN trout_releases r ON r.release_id = rt.release_id AND r.app_id = rt.app_id'
      + '  JOIN trout_release_environments e ON e.release_id = rt.release_id AND e.app_id = rt.app_id'
      + `  WHERE rt.app_id = @appId AND r.deleted_at IS NULL AND e.status = @deployed AND rt.task_id IN (${names.join(', ')})`
      + ') x WHERE x.rn = 1',
      params
    );
    for (const r of rows) {
      out.set(r.task_id, {
        environment: r.environment,
        deployed_at: r.deployed_at ?? null,
        release_label: r.release_label,
      });
    }
    return out;
  }

  /** Every release a task is in, with where each one has got to. */
  async releasesForTask(taskId, q = this.conn) {
    const rows = await q.query(
      'SELECT r.release_id, r.label, r.created_at, e.environment, e.status, e.pipeline_rank, e.deployed_at '
      + 'FROM trout_release_tasks rt '
      + 'JOIN trout_releases r ON r.release_id = rt.release_id AND r.app_id = rt.app_id '
      + 'LEFT JOIN trout_release_environments e ON e.release_id = rt.release_id AND e.app_id = rt.app_id '
      + 'WHERE rt.app_id = @appId AND rt.task_id = @taskId AND r.deleted_at IS NULL '
      + 'ORDER BY r.created_at DESC, e.pipeline_rank, e.environment',
      { appId: this.requireApp(), taskId }
    );
    const out = [];
    for (const r of rows) {
      let release = out.find((x) => x.release_id === r.release_id);
      if (!release) {
        release = { release_id: r.release_id, label: r.label, created_at: r.created_at, environments: [] };
        out.push(release);
      }
      if (r.environment) {
        release.environments.push({
          environment: r.environment,
          status: r.status,
          pipeline_rank: r.pipeline_rank,
          deployed_at: r.deployed_at ?? null,
        });
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- reads ----

  async getTaskByKey(taskKey) {
    return this.conn.queryOne(
      'SELECT task_id, task_key, title, status, priority, sort_order, created_at, updated_at '
      + 'FROM trout_tasks WHERE app_id = @appId AND task_key = @taskKey AND deleted_at IS NULL',
      { appId: this.requireApp(), taskKey }
    );
  }

  async listEvents(taskId) {
    return this.conn.query(
      'SELECT event_id, actor_type, actor_principal_id, field, old_value, new_value, occurred_at '
      + 'FROM trout_task_events WHERE app_id = @appId AND task_id = @taskId '
      + 'ORDER BY occurred_at, event_id',
      { appId: this.requireApp(), taskId }
    );
  }

  /**
   * The triage feed: what happened on this app's tasks since a point in time,
   * oldest first, grouped by task. Comment events carry the comment body, so a
   * triage run reads what people said without a getTask per task.
   *
   * With no `since`, it starts at the last event the agent itself wrote, which
   * is exactly "what happened while I was away".
   *
   * `since` is inclusive, because "everything from this moment" is what a
   * timestamp is asking for. Carrying on from a truncated feed is a different
   * question - "everything after the event I last saw" - and takes the
   * `next_cursor` instead: timestamps are stored to the millisecond, and a burst
   * of writes shares one, so a cursor of time alone would drop whatever else
   * landed in the last millisecond returned. The cursor is (time, event_id), the
   * same order the rows come back in.
   *
   * @param {{since?:Date|null, cursor?:string|null, boardSlug?:string|null,
   *          actorType?:'human'|'agent'|'system'|'any', limit?:number}} opts
   */
  async listChanges({ since = null, cursor = null, boardSlug = null, actorType = 'human', limit = 200 } = {}) {
    const appId = this.requireApp();
    const capped = Math.min(Math.max(limit ?? 200, 1), 1000);

    const resume = parseCursor(cursor);
    let from = resume?.at ?? since;
    let defaulted = false;
    if (!from) {
      // "Since the last event I wrote" is the default because it is the question
      // triage actually asks. No agent events yet means the whole history.
      const last = await this.conn.queryOne(
        "SELECT MAX(occurred_at) AS at FROM trout_task_events WHERE app_id = @appId AND actor_type = 'agent'",
        { appId }
      );
      from = last?.at ? new Date(last.at) : new Date(0);
      defaulted = true;
    }

    const params = { appId, since: from, limit: capped + 1 };
    const where = ['e.app_id = @appId', 't.deleted_at IS NULL'];
    if (resume) {
      where.push('(e.occurred_at > @since OR (e.occurred_at = @since AND e.event_id > @afterId))');
      params.afterId = resume.eventId;
    } else {
      where.push('e.occurred_at >= @since');
    }
    if (actorType && actorType !== 'any') {
      where.push('e.actor_type = @actorType');
      params.actorType = actorType;
    }
    if (boardSlug) {
      where.push('b.slug = @board');
      params.board = boardSlug;
    }

    const rows = await this.conn.query(
      'SELECT e.event_id, e.occurred_at, e.actor_type, e.actor_principal_id, '
      + 'p.display_name AS actor_name, e.field, e.old_value, e.new_value, '
      + 't.task_id, t.task_key, t.title, t.status, t.priority, b.slug AS board_slug, '
      + 'c.body AS comment_body '
      + 'FROM trout_task_events e '
      + 'JOIN trout_tasks t ON t.task_id = e.task_id AND t.app_id = e.app_id '
      + 'JOIN trout_boards b ON b.board_id = t.board_id AND b.app_id = t.app_id '
      + 'LEFT JOIN trout_principals p ON p.principal_id = e.actor_principal_id AND p.app_id = e.app_id '
      + "LEFT JOIN trout_comments c ON e.field = 'comment' AND c.comment_id = e.new_value "
      + '  AND c.app_id = e.app_id AND c.deleted_at IS NULL '
      + `WHERE ${where.join(' AND ')} `
      + 'ORDER BY e.occurred_at, e.event_id '
      + 'OFFSET 0 ROWS FETCH NEXT @limit ROWS ONLY',
      params
    );

    const truncated = rows.length > capped;
    const events = rows.slice(0, capped);

    // Grouped by task: triage works a task at a time, not an event at a time.
    const byTask = new Map();
    for (const r of events) {
      if (!byTask.has(r.task_id)) {
        byTask.set(r.task_id, {
          task_key: r.task_key,
          title: r.title,
          status: r.status,
          priority: r.priority,
          board: r.board_slug,
          changes: [],
        });
      }
      byTask.get(r.task_id).changes.push({
        field: r.field,
        old_value: r.old_value,
        new_value: r.new_value,
        actor_type: r.actor_type,
        actor: r.actor_name ?? (r.actor_type === 'agent' ? 'agent' : null),
        occurred_at: r.occurred_at,
        ...(r.field === 'comment' && r.comment_body != null ? { comment: r.comment_body } : {}),
      });
    }

    const last = events[events.length - 1];
    return {
      since: from,
      since_defaulted: defaulted,
      until: new Date(),
      actor_type: actorType,
      event_count: events.length,
      task_count: byTask.size,
      truncated,
      // Where to carry on from, so a truncated feed is continued, never re-read
      // and never partly skipped.
      next_cursor: last ? `${new Date(last.occurred_at).toISOString()}|${last.event_id}` : cursor ?? null,
      tasks: [...byTask.values()],
    };
  }

  async boardCounts() {
    return this.conn.query(
      'SELECT b.slug AS board_slug, t.status, COUNT(*) AS n '
      + 'FROM trout_boards b LEFT JOIN trout_tasks t '
      + '  ON t.board_id = b.board_id AND t.deleted_at IS NULL '
      + 'WHERE b.app_id = @appId AND b.deleted_at IS NULL '
      + 'GROUP BY b.slug, t.status ORDER BY b.slug, t.status',
      { appId: this.requireApp() }
    );
  }

  /**
   * The board at a glance, for grooming: how much is in each column, what is
   * waiting in the inbox, what is blocked and on what, and what has stopped
   * moving.
   *
   * "Blocked" is wider than the column: any open task either parked in `blocked`
   * or with a live `blocks` link from work that has not finished. Both of those
   * are stuck, and reading the column alone would miss the second.
   *
   * "Stale" is measured from updated_at, which a comment deliberately does not
   * touch: a task somebody is still talking about but nobody has changed in a
   * fortnight is exactly the one worth asking about.
   *
   * Counts come back for every canonical status, zeros included, so a caller
   * reading "todo: 0" learns something rather than having to notice an absence.
   * An unrecognised status is counted under the raw string it was written with:
   * an older client reads a newer value and leaves it alone.
   *
   * @param {{boardSlug?:string|null, staleDays?:number, limit?:number}} opts
   */
  async boardSummary({ boardSlug = null, staleDays = 14, limit = 20 } = {}) {
    const appId = this.requireApp();
    const days = Math.min(Math.max(Number(staleDays) || 14, 1), 365);
    const capped = Math.min(Math.max(limit ?? 20, 1), 200);
    const now = new Date();
    const cutoff = new Date(now.getTime() - days * 86400000);
    const board = boardSlug ? (await this.boardBySlug(boardSlug)).slug : null;
    const scope = board ? 'AND b.slug = @board' : '';
    const p = { appId, board, cutoff, limit: capped };

    const rows = await this.conn.query(
      'SELECT t.status, COUNT(*) AS n FROM trout_tasks t '
      + 'JOIN trout_boards b ON b.board_id = t.board_id AND b.app_id = t.app_id '
      + `WHERE t.app_id = @appId AND t.deleted_at IS NULL ${scope} `
      + 'GROUP BY t.status',
      p
    );
    const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
    for (const r of rows) counts[r.status] = Number(r.n);
    const total = rows.reduce((sum, r) => sum + Number(r.n), 0);
    const closed = rows
      .filter((r) => CLOSED.includes(r.status))
      .reduce((sum, r) => sum + Number(r.n), 0);

    // OFFSET/FETCH rather than TOP throughout: both dialects have it, and the
    // point of writing the Postgres schema before anything needs it is that
    // T-SQL does not leak in here either.
    const page = 'OFFSET 0 ROWS FETCH NEXT @limit ROWS ONLY';

    // The inbox: what humans filed while the agent was away. Oldest first,
    // because the oldest untriaged task is the one that has been ignored longest.
    const inbox = await this.conn.query(
      'SELECT t.task_key, t.title, t.priority, t.created_at, b.slug AS board_slug, '
      + 'p.display_name AS reporter '
      + 'FROM trout_tasks t '
      + 'JOIN trout_boards b ON b.board_id = t.board_id AND b.app_id = t.app_id '
      + 'LEFT JOIN trout_principals p ON p.principal_id = t.reporter_id AND p.app_id = t.app_id '
      + "WHERE t.app_id = @appId AND t.deleted_at IS NULL AND t.status = 'needs_triage' "
      + `${scope} ORDER BY t.created_at, t.task_id ${page}`,
      p
    );

    // Blocked is two facts and the board needs both: the status somebody chose,
    // and a live `blocks` link from work that has not finished. Either one on its
    // own is worth reporting - a task parked in `blocked` with nothing linked to
    // it is the case grooming exists to notice, and a task sitting in `todo`
    // behind an unfinished blocker is work nobody can start. Closed work is not
    // blocked by anything any more, at either end.
    const blocked = await this.conn.query(
      'SELECT t.task_id, t.status, t.task_key, t.title, t.priority, t.updated_at, b.slug AS board_slug '
      + 'FROM trout_tasks t '
      + 'JOIN trout_boards b ON b.board_id = t.board_id AND b.app_id = t.app_id '
      + 'WHERE t.app_id = @appId AND t.deleted_at IS NULL '
      + "AND t.status NOT IN ('done', 'cancelled') "
      + "AND (t.status = 'blocked' OR EXISTS ("
      + '  SELECT 1 FROM trout_task_links l '
      + '  JOIN trout_tasks blocker ON blocker.task_id = l.task_id AND blocker.app_id = l.app_id '
      + '  WHERE l.app_id = t.app_id AND l.related_task_id = t.task_id '
      + "    AND l.link_type = 'blocks' AND l.deleted_at IS NULL "
      + "    AND blocker.deleted_at IS NULL AND blocker.status NOT IN ('done', 'cancelled')"
      + ')) '
      + `${scope} ORDER BY t.updated_at, t.task_id ${page}`,
      p
    );
    // What is blocking each of them, from the link rows. Asked separately so the
    // limit above counts tasks rather than joined rows. A task parked in
    // `blocked` with nothing linked to it comes back blocked by nothing, which
    // is the interesting case and not a gap in the report.
    const blockers = await this.blockersFor(blocked.map((r) => r.task_id));

    // Work in flight that nothing has happened to. in_review counts: a task
    // waiting on an approval nobody gave is as stuck as one nobody is doing.
    const stale = await this.conn.query(
      'SELECT t.task_key, t.title, t.status, t.priority, t.updated_at, '
      + 'b.slug AS board_slug, p.display_name AS assignee '
      + 'FROM trout_tasks t '
      + 'JOIN trout_boards b ON b.board_id = t.board_id AND b.app_id = t.app_id '
      + 'LEFT JOIN trout_principals p ON p.principal_id = t.assignee_id AND p.app_id = t.app_id '
      + 'WHERE t.app_id = @appId AND t.deleted_at IS NULL AND t.updated_at < @cutoff '
      + "AND t.status IN ('in_progress', 'in_review', 'blocked') "
      + `${scope} ORDER BY t.updated_at, t.task_id ${page}`,
      p
    );

    const loose = await this.conn.queryOne(
      "SELECT SUM(CASE WHEN t.priority = 'none' THEN 1 ELSE 0 END) AS unprioritised, "
      + 'SUM(CASE WHEN t.assignee_id IS NULL THEN 1 ELSE 0 END) AS unassigned, '
      + 'SUM(CASE WHEN t.due_at IS NOT NULL AND t.due_at < @now THEN 1 ELSE 0 END) AS overdue '
      + 'FROM trout_tasks t '
      + 'JOIN trout_boards b ON b.board_id = t.board_id AND b.app_id = t.app_id '
      + 'WHERE t.app_id = @appId AND t.deleted_at IS NULL '
      + `AND t.status NOT IN ('done', 'cancelled') ${scope}`,
      { ...p, now }
    );

    return {
      board,
      generated_at: now,
      stale_after_days: days,
      counts,
      total,
      open: total - closed,
      // Grooming's three questions, in the order it asks them.
      needs_triage: inbox.map((r) => ({
        task_key: r.task_key,
        title: r.title,
        priority: r.priority,
        board: r.board_slug,
        reporter: r.reporter ?? null,
        created_at: r.created_at,
        age_days: sinceDays(r.created_at, now),
      })),
      blocked: blocked.map((r) => ({
        task_key: r.task_key,
        title: r.title,
        // The status is part of the answer now the list is wider than the column:
        // `blocked` with nothing blocking it and `todo` behind a live blocker are
        // both here, and they want opposite actions.
        status: r.status,
        priority: r.priority,
        board: r.board_slug,
        updated_at: r.updated_at,
        idle_days: sinceDays(r.updated_at, now),
        blocked_by: blockers.get(r.task_id) ?? [],
      })),
      stale: stale.map((r) => ({
        task_key: r.task_key,
        title: r.title,
        status: r.status,
        priority: r.priority,
        board: r.board_slug,
        assignee: r.assignee ?? null,
        updated_at: r.updated_at,
        idle_days: sinceDays(r.updated_at, now),
      })),
      // Of the open work: how much of it nobody has made a decision about.
      unprioritised: Number(loose?.unprioritised ?? 0),
      unassigned: Number(loose?.unassigned ?? 0),
      overdue: Number(loose?.overdue ?? 0),
      truncated: {
        needs_triage: counts.needs_triage > inbox.length,
        // The blocked list is no longer the blocked column, so the status counts
        // cannot say whether it was cut short. A full page is the only signal
        // there is, as it is for stale.
        blocked: blocked.length === capped,
        // Nothing counts these ahead of time, so a full page is the only signal
        // there is: it may be exactly a page, and saying so is the safe answer.
        stale: stale.length === capped,
      },
    };
  }
}

// ------------------------------------------------------------------ helpers --

/** A refusal the caller should read, as opposed to a fault in trout itself. */
export class TroutRefusal extends Error {
  /**
   * @param {string} message  what a person reads, and what the agent is told.
   * @param {string|null} code  a short tag for the few refusals a caller has to
   *   tell apart in code. Everything else is distinguished by reading it.
   */
  constructor(message, code = null) {
    super(message);
    this.name = 'TroutRefusal';
    this.code = code;
  }
}

const TASK_COLUMNS = 't.task_id, t.app_id, t.board_id, t.task_key, t.title, t.description, t.status, '
  + 't.priority, t.assignee_id, t.reporter_id, t.parent_id, t.due_at, t.started_at, t.completed_at, '
  + 't.sort_order, t.custom_fields, t.created_at, t.updated_at';

const RELEASE_COLUMNS = 'release_id, app_id, label, notes, created_by, created_at';

const CLOSED = ['done', 'cancelled'];

/** Older clients read unknown values raw and leave the row alone - they never write it. */
function assertRecognised(task) {
  const odd = [
    !STATUSES.includes(task.status) && `status "${task.status}"`,
    !PRIORITIES.includes(task.priority) && `priority "${task.priority}"`,
  ].filter(Boolean);
  if (odd.length) {
    throw new TroutRefusal(
      `${task.task_key} has ${odd.join(' and ')}, which this build of trout (${PLUGIN_VERSION}) does not `
      + 'recognise. It is left alone; a newer client wrote it. Upgrade the plugin to change it.'
    );
  }
}

/** Writes trout_task_events rows inside the caller's transaction. */
function eventWriter(tx, { appId, taskId, actorType, actorPrincipalId, now }) {
  return (field, oldValue, newValue) => tx.exec(
    'INSERT INTO trout_task_events (event_id, app_id, task_id, actor_principal_id, actor_type, '
    + 'field, old_value, new_value, occurred_at) '
    + 'VALUES (@eventId, @appId, @taskId, @actorId, @actorType, @field, @old, @new, @now)',
    {
      eventId: newId(), appId, taskId, actorId: actorPrincipalId, actorType, field,
      old: eventValue(oldValue), new: eventValue(newValue), now,
    }
  );
}

/** "<iso timestamp>|<event id>", as listChanges hands it out. Anything else is ignored. */
function parseCursor(cursor) {
  if (!cursor) return null;
  const bar = String(cursor).lastIndexOf('|');
  if (bar < 0) return null;
  const at = new Date(String(cursor).slice(0, bar));
  const eventId = String(cursor).slice(bar + 1);
  if (Number.isNaN(at.getTime()) || !eventId) {
    throw new TroutRefusal(`"${cursor}" is not a cursor from list_changes. Pass its next_cursor, or a timestamp as since.`);
  }
  return { at, eventId };
}

/** Whole days between a stored timestamp and now, for "this has not moved in 21 days". */
function sinceDays(at, now = new Date()) {
  if (!at) return null;
  return Math.max(0, Math.floor((now.getTime() - new Date(at).getTime()) / 86400000));
}

function eventValue(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  return String(v);
}

function sameValue(before, after, column) {
  if (before == null || after == null) return before == null && after == null;
  if (before instanceof Date || after instanceof Date) {
    return new Date(before).getTime() === new Date(after).getTime();
  }
  if (column === 'sort_order') return Number(before) === Number(after);
  return before === after;
}

function dedupe(names) {
  const seen = new Set();
  const out = [];
  for (const raw of names) {
    const name = String(raw).trim();
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push(name);
  }
  return out;
}

function parseJson(text) {
  if (text == null) return null;
  try { return JSON.parse(text); } catch { return text; }
}
