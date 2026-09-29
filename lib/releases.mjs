// Releases: the vocabulary, the pipeline order, and how a commit range becomes a
// list of task keys.
//
// A release is a batch of tasks, not a task. Status is one value and deployment
// is not - a task is in staging *and* not in production at once - so environment
// lives on trout_release_environments and nowhere else, and a task's deployment
// state is derived from it at read time rather than stored. That is what makes
// the badge on a card unable to drift: there is nothing to keep in sync.
//
// The one number this file exists for is pipeline_rank. The badge is "the
// furthest environment reached by any release containing this task", and
// "furthest" is an ordering the database cannot know: one app deploys
// staging -> production, another has three rings. So the rank is worked out here,
// from the project's own config, and written onto the row. Everything that reads
// the badge afterwards - the board's C#, this plugin, a later reporting query -
// takes MAX(pipeline_rank) and needs no environment vocabulary at all.

/** The order most pipelines are in, used when a project's config names none. */
export const DEFAULT_PIPELINE = ['dev', 'test', 'qa', 'staging', 'uat', 'preprod', 'production'];

/**
 * Where a release has got to in one environment. Only `deployed` counts towards
 * the badge: a failed or rolled-back deploy is history, not a place the work is.
 */
export const ENVIRONMENT_STATUSES = ['pending', 'deploying', 'deployed', 'failed', 'rolled_back'];

export const DEPLOYED = 'deployed';

/** The pipeline for a project: its own `environments`, or the default order. */
export function pipelineFor(config) {
  const configured = (config?.environments ?? [])
    .map((e) => String(e ?? '').trim())
    .filter(Boolean);
  return configured.length ? configured : DEFAULT_PIPELINE;
}

/**
 * How far along the pipeline an environment is, 1-based. An environment the
 * pipeline does not name ranks 0 - off the pipeline rather than past the end of
 * it, so an ad-hoc `hotfix-box` never outranks production. Ties fall back to
 * whichever was deployed most recently, which is why an app whose environments
 * are all unknown still gets a sensible badge.
 */
export function environmentRank(environment, pipeline = DEFAULT_PIPELINE) {
  const name = String(environment ?? '').trim().toLowerCase();
  const i = pipeline.findIndex((e) => String(e).trim().toLowerCase() === name);
  return i < 0 ? 0 : i + 1;
}

const escape = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Every task key in a commit log, PR title list, or anything else with keys in
 * it, in the order they first appear.
 *
 * Matching is on the literal key, which is why keys are mandatory in commit
 * messages and PR titles: a commit without one is invisible to release linking,
 * and the task it belongs to never gets a badge. Only this app's board prefixes
 * are looked for, so another system's JIRA-14 in a merge message is not mistaken
 * for one of ours, and the case people typed is normalised to the board's.
 *
 * The number is normalised too: keys are issued without leading zeros, so
 * someone's ACME-0142 means ACME-142 and linking it beats reporting it as a task
 * that does not exist.
 *
 * @param {string} text
 * @param {string[]} prefixes  the key_prefix of every board in this app
 */
export function extractTaskKeys(text, prefixes) {
  const known = new Map();
  for (const p of prefixes ?? []) {
    const clean = String(p ?? '').trim();
    if (clean) known.set(clean.toLowerCase(), clean);
  }
  if (!text || known.size === 0) return [];

  const pattern = new RegExp(`\\b(${[...known.values()].map(escape).join('|')})-(\\d+)\\b`, 'gi');
  const out = [];
  const seen = new Set();
  for (const [, prefix, number] of String(text).matchAll(pattern)) {
    const key = `${known.get(prefix.toLowerCase())}-${number.replace(/^0+(?=\d)/, '')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}
