#!/usr/bin/env node
// trout CLI - the working end of /trout:init, /trout:migrate, /trout:status,
// /trout:grants and /trout:upgrade.
//
// Migrations run from `migrate` alone: never on app startup, and never as a side
// effect of `init` finding a database that already has a schema. The one case
// where `init` applies migrations is a database with no trout_meta at all, which
// is a creation rather than a migration of somebody else's fleet.

import { createInterface } from 'node:readline/promises';
import { stdin, stdout, argv, env, exit } from 'node:process';
import { getDialect } from '../lib/dialects/index.mjs';
import { loadConfig, saveConfig, configSource, LEGACY_CONFIG_PATH, DEFAULT_CONFIG } from '../lib/config.mjs';
import { TroutRepository } from '../lib/repo.mjs';
import { PLUGIN_VERSION, EXPECTED_SCHEMA_VERSION, STATUSES } from '../lib/version.mjs';
import {
  bootstrap, applyPending, pendingMigrations, readMeta, listApps, LOCK_NAME,
} from '../lib/migrate.mjs';
import { scaffoldHost, APP_OWNED_PREFIX } from '../lib/scaffold.mjs';
import { assessAuth } from '../lib/authcheck.mjs';
import {
  BASE_PERMISSIONS, KINDS as GRANT_KINDS, resolveTables, grantStatements, grantScript,
  checkGrants,
} from '../lib/grants.mjs';
import { relative } from 'node:path';
import { pipelineFor } from '../lib/releases.mjs';

// ------------------------------------------------------------------- plumbing --

function parseArgs(args) {
  const out = { _: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) out[a.slice(2, eq)] = a.slice(eq + 1);
      else if (args[i + 1] && !args[i + 1].startsWith('--')) out[a.slice(2)] = args[++i];
      else out[a.slice(2)] = true;
    } else out._.push(a);
  }
  return out;
}

const isTty = () => stdin.isTTY && stdout.isTTY;

async function ask(question, { secret = false } = {}) {
  if (!isTty()) {
    throw new Error(
      `Needed "${question}" but there is no terminal to ask on. Pass it as a flag instead.`
    );
  }
  const rl = createInterface({ input: stdin, output: stdout, terminal: true });
  try {
    return (await rl.question(secret ? `${question} (input hidden is not available here) ` : `${question} `)).trim();
  } finally {
    rl.close();
  }
}

const say = (...a) => console.log(...a);
const warn = (...a) => console.error(...a);

async function withConnection(dialectName, connectionString, fn) {
  const dialect = getDialect(dialectName);
  const conn = await dialect.connect(connectionString);
  try {
    return await fn(conn, dialect);
  } finally {
    await conn.close();
  }
}

/**
 * The admin connection string is prompted for, used once, and never written to
 * disk. TROUT_ADMIN_CONNECTION lets a caller hand it over without it touching a
 * file either.
 */
async function adminConnectionString(args) {
  return args['admin-connection']
    || env.TROUT_ADMIN_CONNECTION
    || ask('Admin connection string (DDL rights; used once, never saved):');
}

// ----------------------------------------------------------------- /trout:status --

/** Release environments ranked under an older `environments` order than the one configured now. */
const rankDrift = (repo, config) => repo.rankDrift(pipelineFor(config));

async function cmdStatus(args) {
  const source = configSource();
  const config = await loadConfig({ required: false });
  const connectionString = args.connection || config.connectionString;
  if (!connectionString) {
    warn(`No connection configured for ${source.project}. `
      + `${source.path} is missing or empty - run /trout:init.`);
    exit(2);
  }

  const report = await withConnection(config.dialect, connectionString, async (conn) => {
    const meta = await readMeta(conn);
    const repo = new TroutRepository(conn);
    const app = config.appSlug ? await repo.findApp(config.appSlug) : null;
    if (app) repo.appId = app.app_id;

    const pending = meta ? await pendingMigrations(conn, config.dialect) : [];
    const skew = await repo.checkSkew();
    const fleet = meta ? await repo.fleet({ schemaVersion: Number(meta.schema_version) }) : [];
    // What this login can do, asked of the database rather than assumed from what
    // somebody once ran. The DELETE line is the one that matters: a board can take
    // uploads for a month before anybody discovers the grant it never got.
    const tables = meta ? await resolveTables(config.dialect, conn) : [];
    const grants = meta ? await checkGrants(conn, { dialect: config.dialect, tables, kind: 'agent' }) : null;
    const attachmentDelete = grants ? grants.attachmentDelete : null;
    return {
      plugin_version: PLUGIN_VERSION,
      expected_schema_version: EXPECTED_SCHEMA_VERSION,
      project: source.project,
      config_path: source.path,
      database: meta
        ? {
          schema_version: Number(meta.schema_version),
          min_client_version: meta.min_client_version,
          applied_at: meta.applied_at,
        }
        : null,
      skew: { level: skew.level, writable: skew.writable, message: skew.message },
      pending_migrations: pending.map((m) => m.filename),
      app: app ? { slug: app.slug, name: app.name, plugin_version: app.plugin_version } : null,
      apps: await listApps(conn),
      fleet,
      boards: app ? await repo.boardCounts() : [],
      // What has shipped lately. The badge on a card is derived from these rows
      // and from nothing else, so a deploy nobody opened a release for is work
      // that shipped invisibly - which is only visible here.
      releases: app ? (await repo.listReleases({ limit: 5 })).releases : [],
      // pipeline_rank is written when the row is written, deliberately: it is how
      // every later reader works out "furthest" without knowing this app's
      // environments. The cost is that reordering `environments` afterwards
      // leaves older rows ranked under the old pipeline, and this is the one
      // place that says so rather than leaving somebody to find it in a badge.
      rank_drift: app ? await rankDrift(repo, config) : [],
      // Whether the privileged role claim is actually arriving in tokens, per app
      // deployment, so a misconfiguration shows up at install rather than the
      // first time somebody tries to approve.
      auth: fleet
        .filter((c) => c.client_kind === 'app')
        .map((c) => ({ app_slug: c.app_slug, deployment_label: c.deployment_label, ...assessAuth(c) })),
      grants: grants && {
        login: grants.login,
        tables: grants.tables,
        missing: grants.missing,
        attachment_delete: attachmentDelete,
      },
    };
  });

  if (args.json) {
    say(JSON.stringify(report, null, 2));
    return;
  }

  say(`trout ${report.plugin_version}  (built against schema ${report.expected_schema_version})`);
  say(`Project:   ${report.project}`);
  say(`Config:    ${report.config_path}`);
  if (!report.database) {
    say('Database:  no trout schema. Run /trout:init.');
    return;
  }
  say(`Database:  schema ${report.database.schema_version}, `
    + `min client ${report.database.min_client_version}, `
    + `last applied ${new Date(report.database.applied_at).toISOString()}`);
  say(`Skew:      ${report.skew.level}${report.skew.writable ? '' : ' - WRITES REFUSED'}`);
  if (report.skew.message) say(`           ${report.skew.message}`);
  say(`Pending:   ${report.pending_migrations.length
    ? report.pending_migrations.join(', ') + '  (run /trout:migrate)'
    : 'none'}`);

  say('');
  say('Apps');
  for (const a of report.apps) {
    say(`  ${a.slug.padEnd(24)} ${String(a.name).padEnd(28)} installed by ${a.plugin_version ?? '?'}`);
  }

  say('');
  say('Fleet');
  if (!report.fleet.length) say('  nothing has checked in yet');
  const behind = [];
  for (const c of report.fleet) {
    const stale = c.plugin_version && c.plugin_version !== PLUGIN_VERSION;
    if (stale) behind.push(`${c.app_slug}/${c.deployment_label}`);
    say(`  ${c.app_slug}/${c.deployment_label}`.padEnd(40)
      + `${String(c.client_kind).padEnd(7)} ${String(c.plugin_version ?? '?').padEnd(8)} `
      + `seen ${new Date(c.last_seen_at).toISOString()}${stale ? '   BEHIND' : ''}`);
  }
  if (behind.length) say(`  behind this build (${PLUGIN_VERSION}): ${behind.join(', ')}`);

  say('');
  say('Approver role');
  if (!report.auth.length) say('  no app deployment has checked in yet - scaffold the board and start the app');
  for (const a of report.auth) {
    const mark = a.ok === true ? 'ok  ' : a.ok === false ? 'FIX ' : '    ';
    say(`  ${mark}${`${a.app_slug}/${a.deployment_label}`.padEnd(36)} ${a.message}`);
  }

  if (report.grants) {
    say('');
    say(`Grants     (connected as ${report.grants.login}, ${report.grants.tables} trout_ tables)`);
    reportGrants(report.grants, report.grants.attachment_delete, 'agent');
  }

  if (report.boards.length) {
    say('');
    say('Board');
    for (const b of report.boards) {
      if (!b.status) { say(`  ${b.board_slug}: empty`); continue; }
      say(`  ${b.board_slug.padEnd(20)} ${String(b.status).padEnd(14)} ${b.n}`);
    }
  }

  if (report.app) {
    say('');
    say('Releases');
    if (!report.releases.length) {
      say('  none yet - the agent opens one at deploy time, from the task keys in the commits');
    }
    for (const r of report.releases) {
      const where = r.environments.length
        ? r.environments.map((e) => `${e.environment} ${e.status}`).join(', ')
        : 'not deployed anywhere yet';
      say(`  ${String(r.label).padEnd(20)} ${String(r.tasks.length).padStart(3)} tasks   ${where}`);
    }
    if (report.rank_drift.length) {
      const [first] = report.rank_drift;
      say(`  note: ${report.rank_drift.length} environment row(s) were ranked under a different pipeline `
        + `(${first.label} ${first.environment}: ${first.stored}, now ${first.expected}). Rank is written `
        + 'when the row is written, so older releases keep the order they shipped under.');
    }
  }
}

// ---------------------------------------------------------------- /trout:migrate --

async function cmdMigrate(args) {
  const config = await loadConfig({ required: false });
  const dialectName = args.dialect || config.dialect || 'sqlserver';
  const connectionString = await adminConnectionString(args);

  await withConnection(dialectName, connectionString, async (conn) => {
    const metaBefore = await readMeta(conn);
    if (!metaBefore) {
      warn('This database has no trout schema. /trout:init creates one; /trout:migrate only moves an existing one.');
      exit(2);
    }

    const apps = await listApps(conn);
    const pending = await pendingMigrations(conn, dialectName);

    say(`Database at schema ${metaBefore.schema_version}, min client ${metaBefore.min_client_version}.`);
    if (!pending.length) {
      say('Nothing pending. No changes made.');
      return;
    }
    say(`Pending: ${pending.map((m) => m.filename).join(', ')}`);
    say('');
    say(`These ${apps.length} app(s) share this database and will be affected:`);
    for (const a of apps) say(`  - ${a.slug} (${a.name}), last installed by plugin ${a.plugin_version ?? '?'}`);

    if (args['dry-run']) {
      say('');
      say('Dry run: nothing applied.');
      return;
    }

    // Confirmed: naming them, not a bare yes.
    const expected = apps.map((a) => a.slug).sort().join(',');
    const given = (args['confirm-apps'] || (isTty()
      ? await ask(`\nType the affected app slugs, comma separated, to confirm:\n  (${expected})\n>`)
      : '')).split(',').map((s) => s.trim()).filter(Boolean).sort().join(',');

    if (given !== expected) {
      warn('');
      warn(`Not confirmed. Expected --confirm-apps "${expected}". Nothing applied.`);
      exit(3);
    }

    await conn.acquireLock(LOCK_NAME);
    try {
      const applied = await applyPending(conn, dialectName, {
        onApplied: (m) => say(`  applied ${m.filename}`),
      });
      const metaAfter = await readMeta(conn);
      say('');
      say(`Applied ${applied.length} migration(s). Schema now ${metaAfter.schema_version}.`);
      say(`min_client_version is still ${metaAfter.min_client_version} - it is never raised automatically.`);
    } finally {
      await conn.releaseLock(LOCK_NAME);
    }
  });
}

// ------------------------------------------------------------------ /trout:grants --

/**
 * The grants a login needs, as a script rather than as a paragraph somebody has
 * to read carefully. Prints by default, applies only when asked, and checks what
 * a connection actually has - which is how the one odd grant (DELETE on
 * trout_attachment_content, so an attachment can be removed) stops being a thing
 * people miss at install and find out about a month later.
 */
async function cmdGrants(args) {
  const config = { ...DEFAULT_CONFIG, ...await loadConfig({ required: false }) };
  const dialectName = args.dialect || config.dialect || 'sqlserver';
  const kind = args.kind || 'app';
  if (!GRANT_KINDS[kind]) {
    warn(`Unknown --kind "${kind}". Known kinds: ${Object.keys(GRANT_KINDS).join(', ')}.`);
    exit(2);
  }

  // --check asks the database what a login can do; everything else needs a login
  // to write about, which the connection string usually already names.
  const runtimeCs = args.connection || config.connectionString;

  if (args.check) {
    if (!runtimeCs) {
      warn('Nothing to check with. Pass --connection <cs>, or run /trout:init first.');
      exit(2);
    }
    await withConnection(dialectName, runtimeCs, async (conn) => {
      const tables = await resolveTables(dialectName, conn);
      const base = await checkGrants(conn, { dialect: dialectName, tables, kind: 'agent' });
      const canDelete = base.attachmentDelete;
      say(`Connected as ${base.login}, ${tables.length} trout_ table(s).`);
      reportGrants(base, canDelete, kind);
      if (base.missing.length || (kind === 'app' && canDelete === false)) {
        say('');
        say(`Fix it with:  node scripts/trout.mjs grants --login ${base.login} --kind ${kind} --apply`);
        exit(3);
      }
    });
    return;
  }

  const login = args.login
    || (runtimeCs && loginOf(dialectName, runtimeCs))
    || await ask('Login to grant to (the database login the app or agent connects as):');

  if (args.apply) {
    // Granting is a privileged act, so it runs under the same admin string
    // migrations use: prompted for, used once, never written down.
    const adminCs = await adminConnectionString(args);
    await withConnection(dialectName, adminCs, async (conn) => {
      const tables = await resolveTables(dialectName, conn);
      if (!tables.length) {
        warn('No trout_ tables in this database. Run /trout:init or /trout:migrate first.');
        exit(2);
      }
      if (dialectName === 'sqlserver') {
        // A server login with no user in this database cannot be granted anything.
        // Creating that user needs no password and no decision, so it is not left
        // to a human; creating the login itself is.
        try {
          await conn.batch(
            `IF NOT EXISTS (SELECT 1 FROM sys.database_principals WHERE name = '${login}')`
            + `\n    CREATE USER [${login}] FOR LOGIN [${login}];`
          );
        } catch (e) {
          warn(`Could not create a database user for ${login}: ${e.message}`);
          warn(`The server login has to exist first: CREATE LOGIN [${login}] WITH PASSWORD = '<a password>';`);
          exit(3);
        }
      }
      const statements = grantStatements({ dialect: dialectName, login, kind, tables });
      for (const sql of statements) {
        await conn.exec(sql);
        say(`  ${sql}`);
      }
      say('');
      say(`Applied ${statements.length} grant(s) to ${login} (${GRANT_KINDS[kind].label}).`);
      say('The admin connection string was used once and has not been written anywhere.');
      say(`Check it from the login's own connection:  node scripts/trout.mjs grants --check --kind ${kind}`);
    });
    return;
  }

  // Printing is the default: the person who can grant these is often not the
  // person asking for them, and a script they can read is a script they will run.
  const tables = runtimeCs
    ? await withConnection(dialectName, runtimeCs, (conn) => resolveTables(dialectName, conn))
      .catch(() => resolveTables(dialectName))
    : await resolveTables(dialectName);
  stdout.write(grantScript({
    dialect: dialectName,
    login,
    kind,
    tables,
    pluginVersion: PLUGIN_VERSION,
    schemaVersion: EXPECTED_SCHEMA_VERSION,
  }));
  warn('');
  warn('Printed, not applied. Add --apply to run it (needs an admin connection string),');
  warn('or --check to ask the database what the login can already do.');
}

/** The login a connection string signs in as, so --login is usually unnecessary. */
function loginOf(dialectName, connectionString) {
  try {
    const parsed = getDialect(dialectName).parseConnectionString(connectionString);
    return parsed?.authentication?.options?.userName || null;
  } catch {
    return null;
  }
}

/**
 * The shared shape of a grants report, used by `grants --check` and by `status`.
 * The DELETE line is reported for every login rather than only the app's, because
 * an agent and an app sharing one login is common and nothing here can tell.
 */
function reportGrants(base, canDelete, kind = 'app') {
  if (base.missing.length) {
    const byPerm = new Map();
    for (const m of base.missing) byPerm.set(m.permission, [...(byPerm.get(m.permission) ?? []), m.table]);
    for (const [p, tables] of byPerm) {
      say(`  ${p.padEnd(10)} MISSING on ${tables.length} table(s): ${tables.slice(0, 4).join(', ')}`
        + `${tables.length > 4 ? ', ...' : ''}`);
    }
  } else {
    say(`  ${BASE_PERMISSIONS.join(', ')}   ok on every trout_ table`);
  }
  if (canDelete === true) {
    say('  DELETE     trout_attachment_content: granted, so attachments can be removed');
  } else if (canDelete === false) {
    say('  DELETE     trout_attachment_content: NOT granted');
    for (const line of (kind === 'app'
      ? ['The app cannot remove an attachment: it refuses with a notice saying a grant is missing.']
      : ["Only the app's runtime login needs this. If the app shares this login, removing an",
        'attachment will be refused until it is granted.'])) {
      say(`             ${line}`);
    }
  }
}

// ------------------------------------------------------------------- /trout:init --

async function cmdInit(args) {
  const before = configSource();
  const existing = await loadConfig({ required: false });
  const config = { ...DEFAULT_CONFIG, ...existing };

  config.dialect = args.dialect || config.dialect || 'sqlserver';
  config.appSlug = args['app-slug'] || config.appSlug || await ask('App slug (committed to config, e.g. acme):');
  config.appName = args['app-name'] || config.appName || config.appSlug;
  config.boardSlug = args['board-slug'] || config.boardSlug || 'default';
  config.boardName = args['board-name'] || config.boardName || `${config.appName} board`;
  config.keyPrefix = (args['key-prefix'] || config.keyPrefix
    || config.appSlug.replace(/[^a-z]/gi, '').slice(0, 2)).toUpperCase();
  config.deploymentLabel = args['deployment-label'] || config.deploymentLabel || 'local';
  config.connectionString = args.connection || config.connectionString
    || await ask('Runtime connection string (least privilege: SELECT/INSERT/UPDATE on trout_ tables):');
  config.hostRepoPath = args['host-repo'] || config.hostRepoPath || '';

  // Step 1: is there a schema at all? The admin login is only needed if there is not.
  let created = false;
  const probe = await withConnection(config.dialect, config.connectionString, (conn) => readMeta(conn))
    .catch((e) => { warn(`Could not connect with the runtime connection string: ${e.message}`); exit(2); });

  if (!probe) {
    say('No trout schema in this database. Creating it needs a login with DDL rights.');
    const adminCs = await adminConnectionString(args);
    await withConnection(config.dialect, adminCs, async (conn, dialect) => {
      await conn.acquireLock(LOCK_NAME);
      try {
        await bootstrap(conn, config.dialect);
        const applied = await applyPending(conn, config.dialect, {
          onApplied: (m) => say(`  applied ${m.filename}`),
        });
        const meta = await readMeta(conn);
        say(`Schema created at version ${meta.schema_version} (${applied.length} migration(s)).`);
        created = true;
      } finally {
        await conn.releaseLock(LOCK_NAME);
      }
    });
    say('The admin connection string was used once and has not been written anywhere.');
  } else {
    // Never a side effect: an existing database is reported on, not migrated.
    say(`Existing trout schema: version ${probe.schema_version}, min client ${probe.min_client_version}.`);
    const pending = await withConnection(config.dialect, config.connectionString,
      (conn) => pendingMigrations(conn, config.dialect));
    if (pending.length) {
      say(`This build carries ${pending.length} migration(s) the database has not got: `
        + `${pending.map((m) => m.filename).join(', ')}.`);
      say('Run /trout:migrate to apply them. init will not migrate a database other apps share.');
    }
  }

  // Step 2: register the app, its default board, and this deployment.
  await withConnection(config.dialect, config.connectionString, async (conn) => {
    const repo = new TroutRepository(conn);
    const skew = await repo.checkSkew();
    if (!skew.writable) {
      warn(skew.message);
      exit(4);
    }
    const app = await repo.upsertApp({ slug: config.appSlug, name: config.appName });
    say(`${app.created ? 'Registered' : 'Found'} app ${app.slug} (${app.app_id}).`);

    const board = await repo.ensureBoard({
      slug: config.boardSlug,
      name: config.boardName,
      keyPrefix: config.keyPrefix,
    });
    say(`${board.created ? 'Created' : 'Found'} board ${board.slug} (${board.board_id}), `
      + `keys ${board.key_prefix}-${board.next_key_seq}...`);

    await repo.heartbeat({ deploymentLabel: config.deploymentLabel, clientKind: 'agent' });
    say(`Checked in as ${config.appSlug}/${config.deploymentLabel} (agent).`);
  });

  // Step 3: scaffold the runtime into the host app, if we know where it is.
  let scaffolded = null;
  if (config.hostRepoPath && !args['no-scaffold']) {
    scaffolded = await runScaffold(config, args);
    config.hostProject = scaffolded.project;
  }

  const path = await saveConfig(config);
  say(`Config written to ${path} - this project's own, outside the repo because it holds a connection string.`);
  if (before.kind === 'legacy') {
    say(`It used to be read from ${LEGACY_CONFIG_PATH}. That file is no longer read; delete it when you are ready.`);
  }

  say('');
  say('Next:');
  if (!created) say('  - /trout:migrate if anything was listed as pending above');
  if (!scaffolded) say('  - pass --host-repo <path> to scaffold the board into the host app');
  say(`  - task keys look like ${config.keyPrefix}-1. They are mandatory in commit messages and PR titles:`);
  say('    release linking matches on that literal string, so a commit without one is invisible at deploy time.');
  say(`  - canonical statuses: ${STATUSES.join(', ')}`);
}

// --------------------------------------------------------------- scaffolding --

/**
 * Write the ASP.NET runtime into the host repo and say what is left for a human:
 * the two Program.cs lines, the connection string, deployed-environment config,
 * and the Entra app role. init never edits startup code or handles the app's
 * secret itself.
 */
async function runScaffold(config, args) {
  const r = await scaffoldHost({
    hostRepo: config.hostRepoPath,
    project: args.project || config.hostProject || null,
    config,
    pluginVersion: PLUGIN_VERSION,
    schemaVersion: EXPECTED_SCHEMA_VERSION,
    dryRun: Boolean(args['dry-run']),
  });
  const dry = args['dry-run'] ? ' (dry run: nothing written)' : '';

  say('');
  say(`Scaffold into ${r.project}${dry}`);
  const width = Math.max(...r.files.map((f) => f.path.length));
  for (const f of r.files) {
    const note = {
      refused: 'EDITED LOCALLY - left alone; it no longer matches the hash trout recorded',
      orphaned: 'LEFT OVER - this build has no template for it; still on disk and still compiled in',
      kept: 'app-owned, kept as it is',
      created: f.owner === 'app' ? 'created (app-owned: yours to edit, never regenerated)' : 'created',
    }[f.action] ?? f.action;
    say(`  ${f.path.padEnd(width)}  ${note}`);
  }
  say(`  ${relativeTo(r.projectDir, r.manifestPath)}`.padEnd(width + 4) + 'content hashes (commit this)');
  say(`  ${relativeTo(r.projectDir, r.settingsPath)}`.padEnd(width + 4) + {
    added: 'Trout section added',
    created: 'created with a Trout section',
    kept: 'already has a Trout section - left alone (app config is written once)',
  }[r.settings]);

  const refused = r.files.filter((f) => f.action === 'refused');
  if (refused.length) {
    warn('');
    warn(`${refused.length} generated file(s) were edited locally and were not overwritten. Move app-specific`);
    warn('changes into Trout/App/, then restore the file from git (or delete it) and scaffold again.');
  }
  reportOrphans(r);

  const h = r.host;
  const todo = [];
  // A Trout section written by an earlier build keeps every key it has, which is
  // the point of writing app config once - and means a release that adds keys lands
  // in a file nobody goes back to. Each of them has a default, so nothing is
  // broken by leaving them out; what is lost is being able to see the setting in
  // the file people actually read.
  if (r.settingsMissing?.length) {
    todo.push([
      `${relativeTo(config.hostRepoPath, r.settingsPath)} has a Trout section from an earlier install,`,
      'and this build writes keys it has not got. The section is app config, written once, so trout',
      'will not edit it. Paste these in, inside "Trout":',
      ...r.settingsMissing.flatMap((m) => {
        const name = m.key.split(':').pop();
        const where = m.key.includes(':') ? `   // inside "${m.key.split(':')[0]}"` : '';
        const [first, ...rest] = `${JSON.stringify(m.value, null, 2)},`.split('\n');
        return [`    "${name}": ${first}${where}`, ...rest.map((l) => `    ${l}`)];
      }),
      'Every one of them has a default, so the app runs without them. They are worth adding anyway:',
      'a cap nobody can see in the config file is a cap nobody knows they can change.',
    ].join('\n'));
  }
  if (!h.frameworkOk) todo.push(`The project targets ${h.targetFramework || 'an unknown framework'}; the scaffold needs net8.0 or later.`);
  if (!h.hasSqlClient) todo.push(`Add the SQL client: dotnet add "${r.project}" package Microsoft.Data.SqlClient`);
  if (!h.hasAddTrout || !h.hasMapTrout) {
    todo.push([
      `In ${h.programPath ? relativeTo(config.hostRepoPath, h.programPath) : 'Program.cs'}:`,
      ...(h.hasAddTrout ? [] : ['    builder.Services.AddTrout(builder.Configuration);   // with the other service registrations']),
      ...(h.hasMapTrout ? [] : ['    app.MapTrout("/trout");                             // after UseAuthentication/UseAuthorization']),
    ].join('\n'));
  }
  todo.push([
    "Give the app its connection string. It is the APP's runtime login, separate from the agent's.",
    'Its grants are a script, not a paragraph to read carefully - print them, or apply them:',
    '    node scripts/trout.mjs grants --login <the app runtime login> --kind app',
    '    node scripts/trout.mjs grants --login <the app runtime login> --kind app --apply',
    'SELECT, INSERT, UPDATE on trout_ tables, no DDL, and DELETE on trout_attachment_content alone,',
    'because removing an attachment deletes its bytes - the one thing trout ever deletes. Without',
    'that one grant the board still works and still takes uploads; only removing a file is refused,',
    'with a notice saying so. Put the string itself in user-secrets locally (not in',
    'appsettings.Development.json, which is usually committed):',
    ...(h.hasUserSecrets ? [] : [`    dotnet user-secrets init --project "${r.project}"`]),
    `    dotnet user-secrets set "ConnectionStrings:TroutDb" "<app runtime connection string>" --project "${r.project}"`,
    'Then check it from the app\'s own connection string, which is the only way to know:',
    '    node scripts/trout.mjs grants --check --kind app --connection "<app runtime connection string>"',
  ].join('\n'));
  todo.push([
    'Deployed environments (init does not guess at these). The Trout section went into',
    'appsettings.Development.json only, so each deployment needs, as App Service settings or Key Vault:',
    '    ConnectionStrings__TroutDb    the app runtime login',
    `    Trout__AppSlug                ${config.appSlug}`,
    '    Trout__DeploymentLabel        production | staging  (explicit: it keys the fleet view)',
    'plus the rest of the Trout section (Claims, ApproverRole, ApproverAllowlist) - or move the',
    'non-secret keys into appsettings.json so every environment shares them.',
  ].join('\n'));
  todo.push([
    'Privileged actions (approve, request changes, reopen) check the Trout.Approver app role. A plugin',
    'cannot add it: paste this into appRoles in the app registration manifest (tenant admin), then',
    'assign it to people:',
    ...JSON.stringify(r.appRole, null, 2).split('\n').map((l) => `    ${l}`),
    'Until then, add external ids (oid) or emails to Trout:ApproverAllowlist. With both empty, the',
    'board says privileged actions are unavailable. /trout:status reports whether the role claim arrives.',
  ].join('\n'));

  todo.push([
    'Where the board appears. Mounting the endpoints gives nobody a way to find them. Ask how people',
    'should reach it: a menu item in the main navigation (recommend this), a link on a page they name,',
    'or nowhere, by URL only. Then edit the navigation the app already has, matching how its existing',
    'entries are written, pointing at the mount path (/trout by default), and gating it the way the',
    'board is gated: any signed-in user. Those files belong to the app, so re-scaffolding never undoes it.',
  ].join('\n'));
  todo.push([
    'Brand it, optionally. The board does not use the host layout - that is what keeps its CSS clear of',
    'the app - so it brands through the Branding keys just written into the Trout section:',
    '    LogoUrl      a path in this app, shown before the app name in the header',
    '    AccentColor  one colour, #rrggbb. The palette is derived from it and lightened or darkened',
    '                 until it passes contrast in both themes, so a brand colour cannot make the',
    '                 board unreadable.',
    '    BackLink     Text and Href: the way back into the app. Without it, the only way off the',
    '                 board is the browser back button.',
  ].join('\n'));

  say('');
  say('Still to do in the host app:');
  todo.forEach((t, i) => {
    const [first, ...rest] = t.split('\n');
    say(`  ${i + 1}. ${first}`);
    for (const line of rest) say(`     ${line}`);
  });
  return r;
}

const relativeTo = (from, to) => relative(from, to).split('\\').join('/');

/**
 * Files trout generated into this project once and this build has no template
 * for. Nothing in trout deletes, so the file is still there - and a .cs file left
 * in a web project is still compiled into it, which is why a build that drops a
 * template must not drop it silently. Its manifest entry stays until the file
 * goes, so every run says so again rather than mentioning it once.
 */
function reportOrphans(r) {
  const orphans = r.files.filter((f) => f.action === 'orphaned');
  if (!orphans.length) return orphans;
  warn('');
  warn(`LEFT OVER: ${orphans.length} file(s) trout generated are not part of this build any more.`);
  warn('They are still on disk, and a generated .cs file in the project still compiles into the app:');
  for (const f of orphans) warn(`  ${f.path}${f.owner === 'app' ? '   (app-owned: yours, delete it or keep it)' : ''}`);
  warn('');
  warn('Delete the ones that are trout\'s. Nothing here deletes them for you, and until they go every');
  warn('run says this again - they stay in the manifest for exactly that reason.');
  return orphans;
}

async function cmdScaffold(args) {
  const config = { ...DEFAULT_CONFIG, ...await loadConfig({ required: false }) };
  config.hostRepoPath = args['host-repo'] || config.hostRepoPath;
  if (!config.hostRepoPath) {
    warn('No host repo. Pass --host-repo <path>, or run /trout:init with it.');
    exit(2);
  }
  if (!config.appSlug) {
    warn('No app slug in the trout config. Run /trout:init first: the scaffold is written for a registered app.');
    exit(2);
  }
  const r = await runScaffold(config, args);
  if (!args['dry-run']) {
    config.hostProject = r.project;
    await saveConfig(config);
  }
}

// ----------------------------------------------------------------- /trout:upgrade --

/**
 * Move a host app onto this build of the plugin.
 *
 * Generated files are copied into each repo, so a fix to one means going round
 * N repos. The thing that makes that survivable is the content hash recorded at
 * scaffold time: a file that still matches the hash trout wrote is regenerated,
 * and a file that does not has been edited locally and is never overwritten.
 * That refusal is the point of the command, so it is reported as a failure -
 * exit 3 - rather than a line in a list somebody scrolls past.
 *
 * The database is read first and never written. The schema is the authority for
 * both halves, so scaffolding code written for schema 3 into an app whose
 * database is still on 2 is worth knowing before the files change, not after.
 */
async function cmdUpgrade(args) {
  const source = configSource();
  const config = { ...DEFAULT_CONFIG, ...await loadConfig({ required: false }) };
  config.hostRepoPath = args['host-repo'] || config.hostRepoPath;
  if (!config.hostRepoPath) {
    warn(`No host repo for ${source.project}. Pass --host-repo <path>, or run /trout:init with it.`);
    exit(2);
  }
  if (!config.appSlug) {
    warn('No app slug in the trout config. Run /trout:init first: the scaffold is written for a registered app.');
    exit(2);
  }

  say(`trout ${PLUGIN_VERSION}  (built against schema ${EXPECTED_SCHEMA_VERSION})`);
  say(`Project:   ${source.project}`);
  say(`Config:    ${source.path}`);

  // Read-only: upgrade never migrates. A developer with DDL rights must not
  // migrate a shared fleet as a side effect of updating one repo's files.
  let behind = [];
  if (config.connectionString) {
    await withConnection(config.dialect, config.connectionString, async (conn) => {
      const meta = await readMeta(conn);
      if (!meta) {
        warn('No trout schema in this database. Run /trout:init.');
        exit(2);
      }
      const repo = new TroutRepository(conn);
      const skew = await repo.checkSkew();
      behind = await pendingMigrations(conn, config.dialect);
      say(`Database:  schema ${meta.schema_version}, min client ${meta.min_client_version}`);
      say(`Skew:      ${skew.level}${skew.writable ? '' : ' - WRITES REFUSED'}`);
      if (skew.message) say(`           ${skew.message}`);
    }).catch((e) => {
      warn(`Could not read the database: ${e.message}`);
      exit(2);
    });
  } else {
    warn('No connection string in the config, so the schema was not checked. Run /trout:init.');
  }

  if (behind.length) {
    say('');
    warn(`This build carries ${behind.length} migration(s) the database has not got: `
      + `${behind.map((m) => m.filename).join(', ')}.`);
    warn('Run /trout:migrate first. The scaffold reads the schema version at startup and works');
    warn('against an older one, so this is a warning and not a refusal - but the two should agree.');
  }

  const r = await runScaffold(config, args);
  const count = (action) => r.files.filter((f) => f.action === action).length;
  const from = r.previous.pluginVersion
    ? `${r.previous.pluginVersion} (schema ${r.previous.schemaVersion ?? '?'})`
    : 'a build that recorded no manifest';

  // What the last run stopped short of. The manifest kept the version those files
  // were really on, so this is not "0.7.0 to 0.7.0 again" with nothing to explain it.
  if (r.previous.incomplete) {
    const i = r.previous.incomplete;
    say('');
    say(`The last run stopped short of ${i.attemptedPluginVersion ?? 'a newer build'}: `
      + `${(i.refused ?? []).length} file(s) were refused, so the manifest still reads ${from}.`);
  }

  const headline = `${count('refused') ? 'Upgrade' : 'Upgraded'} from ${from} `
    + `to ${PLUGIN_VERSION} (schema ${EXPECTED_SCHEMA_VERSION})${count('refused') ? ' is unfinished' : ''}`;

  say('');
  say(`${headline}: `
    + `${count('created')} created, ${count('updated')} updated, ${count('unchanged')} already current, `
    + `${count('refused')} refused, ${count('kept')} app-owned and left alone`
    + `${count('orphaned') ? `, ${count('orphaned')} left over from an earlier build` : ''}.`);

  if (!args['dry-run']) {
    config.hostProject = r.project;
    await saveConfig(config);
  }

  const refused = r.files.filter((f) => f.action === 'refused');
  if (refused.length) {
    warn('');
    warn(`REFUSED: ${refused.length} generated file(s) no longer match the hash trout recorded for them,`);
    warn('so they have been edited locally and this upgrade did not overwrite them:');
    for (const f of refused) warn(`  ${f.path}`);
    warn('');
    warn('Each one is now running last build\'s code. To finish the upgrade: move whatever the edit was');
    warn(`for into ${APP_OWNED_PREFIX}, which trout never regenerates, then restore the file (git checkout,`);
    warn('or delete it) and run /trout:upgrade again.');
    warn('');
    warn(`The manifest still reads ${r.previous.pluginVersion ?? 'no version'}, because that is what those files are on.`);
    warn(`It records ${PLUGIN_VERSION} as the build this run was trying to reach, and which files did not`);
    warn('get there - so the next run reports an upgrade that is still outstanding rather than one');
    warn('from this version to this version.');
    exit(3);
  }

  say('');
  say('Every generated file is on this build. The app-owned files under Trout/App/ and the Trout');
  say('section in appsettings are yours and were left alone; anything new in the section is listed above.');
  if (r.files.some((f) => f.action === 'orphaned')) {
    say('Except for the left-over files listed above: this build does not generate them, and they are');
    say('still in the project. Delete them, and the manifest stops mentioning them.');
  }
}

// ------------------------------------------------------------------------ main --

const USAGE = `trout ${PLUGIN_VERSION}

  node scripts/trout.mjs status  [--json] [--connection <cs>]
  node scripts/trout.mjs migrate [--admin-connection <cs>] [--confirm-apps a,b] [--dry-run]
  node scripts/trout.mjs init    [--app-slug s] [--app-name n] [--board-slug s] [--key-prefix ACME]
                                 [--deployment-label l] [--connection <cs>] [--admin-connection <cs>]
                                 [--host-repo path] [--project path] [--no-scaffold]
  node scripts/trout.mjs scaffold [--host-repo path] [--project path] [--dry-run]
  node scripts/trout.mjs upgrade  [--host-repo path] [--project path] [--dry-run]
  node scripts/trout.mjs grants  [--login name] [--kind app|agent] [--check | --apply]
                                 [--connection <cs>] [--admin-connection <cs>]

The admin connection string may also come from TROUT_ADMIN_CONNECTION. It is used
once and never written to disk.`;

const args = parseArgs(argv.slice(2));
const command = args._[0];

try {
  if (command === 'status') await cmdStatus(args);
  else if (command === 'migrate') await cmdMigrate(args);
  else if (command === 'init') await cmdInit(args);
  else if (command === 'scaffold') await cmdScaffold(args);
  else if (command === 'upgrade') await cmdUpgrade(args);
  else if (command === 'grants') await cmdGrants(args);
  else { say(USAGE); exit(command ? 1 : 0); }
} catch (err) {
  warn(`trout: ${err.message}`);
  exit(1);
}
