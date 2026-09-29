// Version skew. One database, many apps, each on whatever plugin version it last
// installed, so the database is the authority and every client checks itself
// against it on startup:
//
//   below min_client_version -> refuse writes, tell the human to upgrade
//   below schema_version     -> warn, keep working
//   otherwise                -> normal operation
//
// That gives a deliberate lever for the rare breaking change without nagging
// about every additive one.

export function compareVersions(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * @param {{schema_version:number, min_client_version:string}} meta
 * @param {{pluginVersion:string, schemaVersion:number}} client
 * @returns {{level:'ok'|'warn'|'refuse', writable:boolean, message:string|null}}
 */
export function assessSkew(meta, client) {
  if (compareVersions(client.pluginVersion, meta.min_client_version) < 0) {
    return {
      level: 'refuse',
      writable: false,
      message:
        `This build of trout is ${client.pluginVersion}; the database requires at least `
        + `${meta.min_client_version}. Writes are refused until the plugin is upgraded.`,
    };
  }
  if (client.schemaVersion < meta.schema_version) {
    return {
      level: 'warn',
      writable: true,
      message:
        `The database is at schema version ${meta.schema_version}; this build was written `
        + `against ${client.schemaVersion}. Still safe to use - upgrade when convenient.`,
    };
  }
  if (client.schemaVersion > meta.schema_version) {
    return {
      level: 'warn',
      writable: true,
      message:
        `This build expects schema version ${client.schemaVersion}; the database is at `
        + `${meta.schema_version}. Run /trout:migrate to bring the database up.`,
    };
  }
  return { level: 'ok', writable: true, message: null };
}
