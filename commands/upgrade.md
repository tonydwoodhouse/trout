---
description: Move a host app's scaffolded runtime onto this build of the plugin, refusing to overwrite any generated file that has been edited locally.
argument-hint: "[--dry-run]"
allowed-tools: Bash, Read, Edit
---

# /trout:upgrade

Generated files are **copied** into each host repo, not referenced from a
package. So a fix to one of them means going round every repo that has a copy,
and the thing that makes that survivable is the content hash recorded at
scaffold time.

```bash
# see what would change, write nothing
node "${CLAUDE_PLUGIN_ROOT}/scripts/trout.mjs" upgrade --dry-run

# do it
node "${CLAUDE_PLUGIN_ROOT}/scripts/trout.mjs" upgrade
```

## What it does

1. **Reads the database.** Schema version, `min_client_version`, version skew,
   and whether this build carries migrations the database has not got. It never
   writes: a developer updating one repo's files must not migrate a shared fleet
   as a side effect. Pending migrations are a warning, not a refusal — the
   scaffold reads the schema version at startup and works against an older one —
   but run `/trout:migrate` first, so the two agree.
2. **Regenerates every generated file**, each headed "do not hand-edit", and
   rewrites `Trout/.trout-manifest` with the new hashes.
3. **Refuses any file whose content no longer matches its recorded hash.** That
   file has been edited locally and the edit wins. It is left exactly as it is.
   The manifest's version then stays at the build those files are actually on,
   and records this build as the one the run was trying to reach along with the
   files that did not get there — so the next run reports an upgrade that is
   still outstanding rather than one from this version to this version.
4. **Names any file left over from an earlier build.** If a build stops
   generating a template, the file it wrote last time is still in the project and
   still compiled into the app. Nothing here deletes it, so it is listed every
   run — its manifest entry is kept for that — until somebody removes it.
5. **Leaves the app-owned files alone.** Anything under `Trout/App/` — the
   resolver in particular — is written once and never regenerated, and so is the
   `Trout` section in `appsettings`. Keys this build adds to that section are
   printed for pasting rather than written, because it is app config.

## When it refuses

It exits **3** and names each refused file. Every one of them is still running
last build's code, which is the point of saying so loudly rather than listing it
among the successes.

To finish the upgrade:

1. Work out what the local edit was for.
2. Move it into `Trout/App/`, which trout never regenerates. That is what the
   directory is for: the resolver seam exists because a stable identity claim, a
   privileged-access check and board visibility genuinely vary per app.
3. Restore the generated file — `git checkout` it, or delete it — and run
   `/trout:upgrade` again.

If the edit was a fix to trout itself, it belongs in the plugin's template, not
in one host's copy. Make it there and re-upgrade every host.

## Afterwards

- The host still needs building and running; the upgrade only writes files.
- `/trout:status` shows the fleet, so a deployment still on the old plugin
  version is visible after the new build is deployed.
- `Trout/.trout-manifest` is committed. It is what the next upgrade compares
  against, so an upgrade run against an uncommitted tree gives a reviewer no way
  to see what changed.
