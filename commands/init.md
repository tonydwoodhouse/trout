---
description: Create or join the central trout database, register this app and its board, and write the plugin config.
argument-hint: "[app-slug]"
allowed-tools: Bash, Read, Write, Edit
---

# /trout:init

Set this repository up as a trout host app.

## What it does, in order

1. Connects with the **runtime** connection string and looks for `trout_meta`.
2. **If there is no schema**, asks for an **admin** connection string with DDL rights,
   takes the migration lock, and applies every migration. The admin string is used
   once and never written to disk.
3. **If there is a schema already**, it reports the versions and *stops there*.
   It does not migrate. Other apps share this database, and a developer with DDL
   rights must not silently migrate the fleet — that is what `/trout:migrate` is for,
   with its own confirmation.
4. Registers the app (`trout_apps`), its default board (`trout_boards`), and this
   deployment (`trout_app_clients`).
5. **Scaffolds the ASP.NET runtime** into the host repo's web project (when given
   `--host-repo`): `Trout/*.cs` and `Trout/Components/*.razor`, each headed "do not
   hand-edit", with content hashes in `Trout/.trout-manifest`; the app-owned resolver
   `Trout/App/AppTroutUserResolver.cs`, written once and never regenerated; and a
   `Trout` section in `appsettings.Development.json` if there is not one already.
   A generated file that has been edited locally is refused, not overwritten.
6. Writes the config for **this project** - `~/.trout/projects/<project>-<hash of
   its path>.json`, one file per project rather than one per plugin install, so a
   second host repo cannot overwrite the first one's. It sits outside any
   repository because it holds a connection string. `TROUT_CONFIG` names a file
   outright if it has to live somewhere else.
7. trout-mcp reads that config only when it starts, so tell the user to restart the
   Claude Code session (or reconnect `trout` with `/mcp`) before using the task tools.

## Run it

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/trout.mjs" init \
  --app-slug <slug> \
  --app-name "<name>" \
  --key-prefix <PREFIX> \
  --deployment-label <production|staging|you-local> \
  --connection "<runtime connection string>"   --host-repo "<path to the host app's repo>"   # [--project <web project>] if it has several
```

To re-run only the scaffold later: `node "${CLAUDE_PLUGIN_ROOT}/scripts/trout.mjs" scaffold [--dry-run]`.

Ask the user for anything not supplied. Specifically:

- **app slug** — human-chosen and committed to config. A generated id would fragment
  reporting across environments, so never invent one; ask.
- **key prefix** — the `ACME` in `ACME-142`. Short, uppercase, per board.
- **deployment label** — `production`, `staging`, `sam-laptop`. Explicit, because
  machine names and generated ids churn and staging must report its version
  independently of production.
- **runtime connection string** — a least-privilege login: `SELECT`, `INSERT`,
  `UPDATE` on `trout_` tables, no DDL, and `DELETE` on `trout_attachment_content`
  alone. Removing an attachment deletes its bytes — the one thing trout ever
  deletes — so without that one grant uploads and downloads work and removals are
  refused with a notice naming it. `/trout:grants` writes that grant script and
  checks it; do not hand-write the list.
- **deploy pipeline** (optional) — `environments` in the project config, in order,
  e.g. `["staging", "production"]`. It is what decides which environment counts as
  further along when the deployment badge on a card is worked out, and it can be
  left unset: `lib/releases.mjs` has a sensible default order, and an environment
  outside the pipeline ranks below all of them. Not prompted for; mention it when
  the app's pipeline is not dev/test/qa/staging/uat/preprod/production.
- **admin connection string** — only if the database has no schema yet. Pass it as
  `--admin-connection` or in `TROUT_ADMIN_CONNECTION`. Never write it into a file,
  never echo it back, never put it in a commit.

## Afterwards

The command prints a numbered "still to do in the host app" list. Work through it
with the user:

1. **Program.cs** — add the two lines it prints, if it says they are missing:
   `builder.Services.AddTrout(builder.Configuration);` with the other registrations,
   and `app.MapTrout("/trout");` after `UseAuthentication` / `UseAuthorization`.
   Make these edits yourself; show the diff.
2. **The app's connection string** — the app's own runtime login, separate from the
   agent's. Locally it goes in user-secrets (`ConnectionStrings:TroutDb`), never in
   `appsettings.Development.json`, which is usually committed. Give the user the
   commands; do not ask them to paste the secret to you.
3. **Deployed environments** — relay the settings it lists. Do not guess at them.
4. **The Trout.Approver app role** — show the app-role JSON. Adding it is a tenant
   change the user (or a tenant admin) makes in Entra. Until then, privileged actions
   fall back to `Trout:ApproverAllowlist`.
5. **Every login path** — the board authorises `HttpContext.User`, so a login that
   only writes session state cannot reach `/trout`. Find each way a user can log in
   and check it calls `SignInAsync` (or goes through a handler that does, as OIDC
   does). Report any that don't, and what the fix is: sign in to the cookie scheme
   with a distinguishable `AuthenticationType`, map it in
   `Trout/App/AppTroutUserResolver.cs`, and make the login page honour a local
   `ReturnUrl` for a signed-in user. Offer to make the change; don't make it unasked,
   because it touches the app's authentication.
6. **Where the board appears** — ask the user how people should reach it:
   - a **menu item** in the app's main navigation (recommend this);
   - a **link on a page** they name;
   - **nowhere** — by URL only.

   For a menu item or link, find the app's own navigation (its `_Layout`, nav
   partial or menu component), match how the existing entries are written, and add
   one pointing at the mount path (`/trout`), labelled **Trout** so people know the
   name to use when they talk about it (the board's own header says Trout too);
   use another label only if the user asks for one. If the app hides menu items by
   permission, gate this one the same way the board is: any signed-in user. Show
   the diff. The edit lives in app-owned files, so re-scaffolding never touches it.
   If the navigation can't be found, say so and give the snippet instead of guessing.

Then tell the user:

- which app and board were registered, and what their task keys will look like;
- that task keys are **mandatory in commit messages and PR titles** — release
  linking matches on the literal string, so a commit without one is invisible to
  the agent at deploy time;
- anything the command listed as pending, and that `/trout:migrate` is what applies it;
- that once the app runs and someone opens `/trout`, `/trout:status` reports whether
  the approver role claim is arriving in their tokens.
