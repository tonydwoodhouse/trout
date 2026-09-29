// Version constants and the canonical vocabulary. Everything that needs to know
// "what version am I" reads it from here, so the plugin has one answer.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));

export const PLUGIN_VERSION = JSON.parse(
  readFileSync(join(here, '..', 'package.json'), 'utf8')
).version;

// The schema this build of the plugin was written against. The database is still
// the authority: the runner never assumes the two agree.
export const EXPECTED_SCHEMA_VERSION = 3;

// Raised by hand, never by a migration. See lib/skew.mjs.
export const INITIAL_MIN_CLIENT_VERSION = '0.0.0';

// Fixed. Display labels and column order are app config, not data. A client that
// meets a value outside this list renders the raw string and leaves the row alone
// - it must never throw, because an older client will meet newer values.
export const STATUSES = [
  'backlog',
  'needs_triage',
  'todo',
  'in_progress',
  'blocked',
  'in_review',
  'done',
  'cancelled',
];

export const PRIORITIES = ['none', 'low', 'medium', 'high', 'urgent'];

// Typed relationships between tasks. Stored one way round only: the pair plus
// the type is the primary key, and a reader looks at both directions, so
// "ACME-9 blocks ACME-4" and "ACME-4 is blocked by ACME-9" are one row seen from two
// ends rather than two rows that can fall out of step.
export const LINK_TYPES = ['blocks', 'relates_to', 'duplicates'];

/** What the same row is called from the other task. A symmetric relation is its own inverse. */
export const LINK_INVERSE = {
  blocks: 'blocked_by',
  duplicates: 'duplicated_by',
  relates_to: 'relates_to',
};

/**
 * Every name link_tasks accepts, and what it stores: the canonical type, and
 * whether the two tasks swap places to get there. Naming the inverse swaps the
 * pair instead of writing a second row, because two rows for one fact is how a
 * link comes off one task and stays on the other.
 */
export const LINK_ALIASES = {
  blocks: ['blocks', false],
  blocked_by: ['blocks', true],
  duplicates: ['duplicates', false],
  duplicate_of: ['duplicates', false],
  duplicated_by: ['duplicates', true],
  relates_to: ['relates_to', false],
  related_to: ['relates_to', false],
};

export const ACTOR_TYPES = ['human', 'agent', 'system'];
