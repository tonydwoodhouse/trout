// The data behind the landing page's board screenshots (scripts/screenshot-board.mjs).
//
// Generic product work only: exports, sign-in, invoices, search, settings,
// notifications, onboarding emails, CSV import. No organisation names, no hint of
// any business. People are
// invented first names. No logo and no accent colour: the plain 1.0 board.

/** Who the stub sign-in says is looking, and the others who have used the board. */
export const SIGNED_IN = { name: 'Maya', externalId: '00000000-0000-0000-0000-0000000a11ce' };
export const PEOPLE = [
  SIGNED_IN,
  { name: 'Theo', externalId: '00000000-0000-0000-0000-00000000be70' },
  { name: 'Priya', externalId: '00000000-0000-0000-0000-00000000c0de' },
];

// A task filed by a person (`reporter`) lands in the inbox and is triaged by the
// agent at its first step; one the agent filed starts in its column. `steps` are
// what happened afterwards, oldest first; a step with `by` is a person's.
const FEATURED = 'CSV export includes hidden columns';

const TASKS = [
  // The inbox: filed by people, not yet triaged.
  { title: 'CSV import skips rows with a blank first column', status: 'needs_triage', reporter: 'Theo', daysAgo: 1 },
  { title: 'Notification emails arrive twice after a password reset', status: 'needs_triage', reporter: 'Priya', daysAgo: 0.6 },
  { title: 'Search should match partial words', status: 'needs_triage', reporter: 'Maya', daysAgo: 0.2 },

  { title: 'Saved filters on the search page', status: 'backlog', priority: 'low', labels: ['search'], daysAgo: 30 },
  { title: 'Weekly digest of notifications', status: 'backlog', priority: 'low', labels: ['notifications'], daysAgo: 26 },
  { title: 'Bulk archive from the list view', status: 'backlog', priority: 'none', daysAgo: 22 },
  { title: 'Dark mode for the settings pages', status: 'backlog', priority: 'low', labels: ['settings'], daysAgo: 18 },

  { title: 'Onboarding email links to the getting-started guide', status: 'todo', priority: 'medium', labels: ['email'], daysAgo: 12 },
  { title: 'Invoice numbers in search results', status: 'todo', priority: 'medium', labels: ['search', 'invoices'], daysAgo: 10 },
  { title: 'Remember the last-used sort order', status: 'todo', priority: 'low', daysAgo: 9 },
  {
    title: 'Settings page times out with many team members', status: 'todo', priority: 'high', labels: ['settings', 'bug'],
    reporter: 'Priya', daysAgo: 4, steps: [{ daysAgo: 3.8, triage: 'todo' }],
  },

  {
    title: 'PDF export of invoices', status: 'in_progress', priority: 'high', labels: ['exports', 'invoices'],
    assignee: 'Maya', daysAgo: 14, steps: [
      { daysAgo: 6, move: 'in_progress' },
      { daysAgo: 2, comment: 'Layout done. Working through page breaks on long invoices next.' },
    ],
  },
  {
    title: 'Sign-in with a magic link', status: 'in_progress', priority: 'urgent', labels: ['sign-in'],
    assignee: 'Theo', daysAgo: 11, steps: [{ daysAgo: 3, move: 'in_progress' }],
  },
  {
    title: 'Notification preferences in settings', status: 'in_progress', priority: 'medium', labels: ['settings', 'notifications'],
    daysAgo: 8, steps: [{ daysAgo: 1, move: 'in_progress' }],
  },

  {
    title: 'Single sign-on for team accounts', status: 'blocked', priority: 'high', labels: ['sign-in'], daysAgo: 13,
    steps: [{
      daysAgo: 2.5, move: 'blocked',
      comment: 'Blocked on the magic-link sign-in: both change the same session handling, so this waits until that is merged.',
    }],
  },
  {
    title: 'Scheduled exports to cloud storage', status: 'blocked', priority: 'medium', labels: ['exports'], daysAgo: 16,
    steps: [
      { daysAgo: 5, move: 'blocked', comment: 'Waiting on storage credentials for the staging environment.' },
      { daysAgo: 4, by: 'Theo', comment: 'Asked for them on Monday. Should have them this week.' },
    ],
  },

  {
    title: 'Invoice totals round to the nearest cent', status: 'in_review', priority: 'high', labels: ['invoices', 'bug'],
    reporter: 'Theo', daysAgo: 9, steps: [
      { daysAgo: 8.5, triage: 'todo' },
      { daysAgo: 4, move: 'in_progress' },
      { daysAgo: 1.5, move: 'in_review', comment: 'Ready for review on staging. Totals are rounded once, at the end, rather than per line.' },
    ],
  },
  {
    title: 'Resend the welcome email from the user list', status: 'in_review', priority: 'medium', labels: ['email'], daysAgo: 10,
    steps: [{ daysAgo: 5, move: 'in_progress' }, { daysAgo: 1.4, move: 'in_review' }],
  },
  {
    title: 'Search results paginate past 100', status: 'in_review', priority: 'medium', labels: ['search'], daysAgo: 7,
    steps: [{ daysAgo: 4, move: 'in_progress' }, { daysAgo: 0.5, move: 'in_review' }],
  },

  {
    title: FEATURED, status: 'done', priority: 'high', labels: ['exports', 'bug'], reporter: 'Maya', assignee: 'Theo', daysAgo: 21,
    description: 'Exporting the list view to CSV writes every column, including the ones hidden in the view. '
      + 'The file should match what is on screen: the visible columns, in the order they are shown.\n\n'
      + 'Steps: hide two columns on the list view, export to CSV, open the file.',
    steps: [
      { daysAgo: 20.8, triage: 'todo', comment: 'Reproduced: the export reads the full column set rather than the view\'s. Prioritised high, since the file goes to people outside the team.' },
      { daysAgo: 16, move: 'in_progress' },
      { daysAgo: 13, move: 'in_review', comment: 'Ready for review. The export now uses the view\'s visible columns and their order. To check: hide a column, reorder two, export.' },
      { daysAgo: 12, by: 'Maya', comment: 'Checked with three hidden columns and a reordered view. The file matches the screen. Approving.' },
      { daysAgo: 12, by: 'Maya', move: 'done' },
    ],
  },
  {
    title: 'Password reset links expire after 24 hours', status: 'done', priority: 'high', labels: ['sign-in'], daysAgo: 24,
    steps: [{ daysAgo: 19, move: 'in_progress' }, { daysAgo: 14, move: 'in_review' }, { daysAgo: 12, by: 'Theo', move: 'done' }],
  },
  {
    title: 'CSV import detects the delimiter', status: 'done', priority: 'medium', labels: ['import'], daysAgo: 27,
    steps: [{ daysAgo: 20, move: 'in_progress' }, { daysAgo: 15, move: 'in_review' }, { daysAgo: 12, by: 'Maya', move: 'done' }],
  },
  {
    title: 'Unread count on the notification bell', status: 'done', priority: 'medium', labels: ['notifications'], daysAgo: 25,
    steps: [{ daysAgo: 18, move: 'in_progress' }, { daysAgo: 13.5, move: 'in_review' }, { daysAgo: 12, by: 'Priya', move: 'done' }],
  },
];

export const STOCK = {
  slug: 'stock',
  name: 'Stock',
  prefix: 'STCK',
  boardSlug: 'product',
  boardName: 'Product board',
  featured: FEATURED,
  tasks: TASKS,
  // [from, type, to, daysAgo]
  links: [
    ['Sign-in with a magic link', 'blocks', 'Single sign-on for team accounts', 2.5],
    ['PDF export of invoices', 'relates_to', 'Invoice totals round to the nearest cent', 4],
  ],
  releases: [
    {
      label: '1.4.0', notes: 'Exports, sign-in and notification fixes.', daysAgo: 11.5,
      tasks: [FEATURED, 'Password reset links expire after 24 hours', 'CSV import detects the delimiter', 'Unread count on the notification bell'],
      environments: [['staging', 11], ['production', 8]],
    },
    {
      label: '1.5.0', notes: 'Invoice rounding and the welcome email.', daysAgo: 1.2,
      tasks: ['Invoice totals round to the nearest cent', 'Resend the welcome email from the user list'],
      environments: [['staging', 1]],
    },
  ],
};

/** The other two apps on the same database. [title, status, priority, daysAgo] */
export const OTHER_APPS = [
  {
    slug: 'sales', name: 'Sales', prefix: 'SALE', tasks: [
      ['Two-step sign-in for admins', 'in_progress', 'high', 6],
      ['Export the activity log', 'todo', 'medium', 9],
      ['Time zone in account settings', 'backlog', 'low', 15],
      ['Invoice reminder emails', 'needs_triage', 'none', 1],
    ],
  },
  {
    slug: 'portal', name: 'Portal', prefix: 'PORT', tasks: [
      ['Onboarding checklist on first sign-in', 'in_review', 'medium', 8],
      ['Keyboard shortcut for search', 'todo', 'low', 11],
      ['Notification preferences page', 'backlog', 'medium', 20],
    ],
  },
];
