// Is the privileged role claim actually arriving? A plugin cannot assign the
// Entra app role, so /trout:status reports what each app deployment has seen of
// its users' tokens (003_app_client_auth.sql) - a misconfiguration then shows up
// at install rather than the first time somebody tries to approve.

const when = (d) => new Date(d).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

/**
 * @param {object} row  a trout_app_clients row with the schema 3 columns
 * @returns {{state:string, ok:boolean|null, message:string}}
 */
export function assessAuth(row) {
  if (!('principal_seen_at' in row)) {
    return { state: 'unknown', ok: null, message: 'database is below schema 3, so nothing is recorded; run /trout:migrate' };
  }
  const claim = row.role_claim_type || 'roles';
  const role = row.approver_role || 'Trout.Approver';
  const allow = Number(row.allowlist_count ?? 0);
  const fallback = allow > 0
    ? `privileged actions fall back to the allowlist (${allow} ${allow === 1 ? 'entry' : 'entries'})`
    : 'the allowlist is empty, so nobody can approve or reopen';

  if (!row.principal_seen_at) {
    return {
      state: 'no_sign_ins',
      ok: null,
      message: `nobody has opened the board on this deployment yet, so there is no token to check (checking ${claim} for ${role})`,
    };
  }
  if (row.approver_seen_at) {
    return { state: 'role_arriving', ok: true, message: `${role} is arriving in ${claim} (last seen ${when(row.approver_seen_at)})` };
  }
  if (row.role_claim_seen_at) {
    return {
      state: 'role_not_assigned',
      ok: false,
      message: `${claim} arrives, but nobody signed in so far has ${role}: assign it in Entra; meanwhile ${fallback}`,
    };
  }
  return {
    state: 'no_role_claim',
    ok: false,
    message: `people have signed in (last ${when(row.principal_seen_at)}) but their tokens carry no ${claim} claim: `
      + `add the ${role} app role to the registration and assign it; meanwhile ${fallback}`,
  };
}
