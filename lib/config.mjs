// Plugin-side configuration: one file per project, not one per plugin install.
//
// Deliberately the plugin's own file rather than the host app's appsettings.json:
// the agent's connection is a separate least-privilege login from the app's, and
// the two should not be able to drift into each other.
//
// It lives under the user's home rather than in the project, because what it
// holds - a connection string and a deployment label like `sam-laptop` -
// belongs to this person on this machine, not to the repository. Keying it by
// the project's path is what lets one plugin install serve several host repos:
// the CLI and the MCP server both start from their working directory, so they
// land on the same file for the project they are being run in.
//
// The admin connection string used for migrations is prompted for, used once and
// never written here.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

/** Where the per-project configs are kept. TROUT_HOME moves the whole store. */
export const configHome = () => process.env.TROUT_HOME || join(homedir(), '.trout');

/** Where the config used to live, before it was keyed by project. Still read. */
export const LEGACY_CONFIG_PATH = join(here, '..', 'trout.config.json');

/**
 * The project a command is being run in: the repository root above the working
 * directory, so `node scripts/trout.mjs status` from a subdirectory is the same
 * project as from the top. A directory that is not a repository is its own
 * project. TROUT_PROJECT says which one explicitly.
 */
export function findProjectRoot(from = process.cwd()) {
  if (process.env.TROUT_PROJECT) return resolve(process.env.TROUT_PROJECT);
  let dir = resolve(from);
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir;
    const up = dirname(dir);
    if (up === dir) return resolve(from);
    dir = up;
  }
}

// Two checkouts of the same repo in different directories are two projects, and
// the same directory reached two ways (a symlink, or Windows' casing) is one.
function canonical(path) {
  let p = path;
  try { p = realpathSync.native ? realpathSync.native(path) : realpathSync(path); } catch { /* not there yet */ }
  p = resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

/**
 * The config file for a project. The name carries the directory so the store is
 * readable by eye; the hash is what actually identifies it, since two projects
 * can share a directory name.
 */
export function configPathFor(projectRoot) {
  const full = canonical(projectRoot);
  const hash = createHash('sha256').update(full).digest('hex').slice(0, 8);
  const slug = basename(full).replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase() || 'project';
  return join(configHome(), 'projects', `${slug.slice(0, 40)}-${hash}.json`);
}

/**
 * Whether the old plugin-root config is this project's. It belongs to whichever
 * host repo it was last pointed at, so handing it to a different project would
 * be the bug this file exists to fix - a second repo picking up the first one's
 * board. An older config that never named a host repo is taken as this one's,
 * since there is nothing to say otherwise and it used to be read here anyway.
 */
function legacyBelongsTo(project) {
  if (!existsSync(LEGACY_CONFIG_PATH)) return false;
  try {
    const raw = JSON.parse(readFileSync(LEGACY_CONFIG_PATH, 'utf8'));
    if (!raw.hostRepoPath) return true;
    const pluginRoot = dirname(LEGACY_CONFIG_PATH);
    const wanted = canonical(project);
    // A relative host repo was written next to this file, so that is what it is
    // relative to; the working directory is a second guess for a config written
    // from somewhere else. The plugin root itself counts: that is trout's own repo.
    return [
      resolve(pluginRoot, raw.hostRepoPath),
      resolve(raw.hostRepoPath),
      pluginRoot,
    ].some((candidate) => canonical(candidate) === wanted);
  } catch {
    return false;
  }
}

/**
 * Which file a command will read, and why that one. The legacy path is a
 * fallback for an install configured before the config moved: it is read, never
 * written, so the first `init` after upgrading moves the config into the store.
 */
export function configSource({ project = findProjectRoot() } = {}) {
  if (process.env.TROUT_CONFIG) {
    return { path: process.env.TROUT_CONFIG, project, kind: 'override' };
  }
  const path = configPathFor(project);
  if (!existsSync(path) && legacyBelongsTo(project)) {
    return { path: LEGACY_CONFIG_PATH, project, kind: 'legacy' };
  }
  return { path, project, kind: 'project' };
}

/** The file this process would read now. Recomputed, since `init` creates it. */
export const configPath = () => configSource().path;

export const DEFAULT_CONFIG = {
  projectPath: '',           // the project this config belongs to; written by init
  dialect: 'sqlserver',
  connectionString: '',      // runtime login: SELECT/INSERT/UPDATE on trout_ tables, no DDL, no DELETE
  appSlug: '',               // human-chosen, committed to the host app's config
  appName: '',
  boardSlug: 'default',
  boardName: '',
  keyPrefix: '',             // ACME in ACME-142
  deploymentLabel: 'local',  // production | staging | sam-laptop
  environments: [],          // this app's deploy pipeline, in order; empty means lib/releases.mjs's default
  hostRepoPath: '',          // where /trout:init scaffolds the ASP.NET runtime
  hostProject: '',           // the web project inside it, relative to hostRepoPath
};

export async function loadConfig({ required = true } = {}) {
  const source = configSource();
  if (!existsSync(source.path)) {
    if (!required) return { ...DEFAULT_CONFIG };
    throw new Error(
      `No trout config for ${source.project}. Run /trout:init in the host app's repository first.`
    );
  }
  const raw = JSON.parse(await readFile(source.path, 'utf8'));
  return { ...DEFAULT_CONFIG, ...raw };
}

/**
 * Always writes the project's own file, never the legacy one, so upgrading an
 * install is nothing more than running `init` again.
 */
export async function saveConfig(config) {
  const project = findProjectRoot();
  const path = process.env.TROUT_CONFIG || configPathFor(project);
  const ordered = { ...DEFAULT_CONFIG, ...config, projectPath: project };
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(ordered, null, 2)}\n`, 'utf8');
  return path;
}

export function assertUsable(config) {
  const missing = ['connectionString', 'appSlug', 'boardSlug'].filter((k) => !config[k]);
  if (missing.length) {
    throw new Error(`trout config is incomplete: ${missing.join(', ')} not set. Run /trout:init.`);
  }
}
