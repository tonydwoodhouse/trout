# Host integration

How the scaffolded runtime is wired into an ASP.NET Core app, how it finds out
who is signed in, and how a host moves onto a new Trout build.

## What gets scaffolded

`/trout:init` (or `node scripts/trout.mjs scaffold`) writes into the host's web
project:

| Path | Owner | Regenerated |
| --- | --- | --- |
| `Trout/*.cs`, `Trout/Components/*.razor` | Trout | Yes. Each file is headed "do not hand-edit" and its hash is recorded |
| `Trout/.trout-manifest` | Trout | Yes. It records the build the files are from and a hash for each file |
| `Trout/App/AppTroutUserResolver.cs` | The app | No. Written once |
| The `Trout` section of `appsettings.Development.json` | The app | No. Written once |

Everything generated lives in the fixed `Trout.AspNetCore` namespace, so the files
are identical across apps and a content hash means the same thing everywhere. The
manifest has no `.json` extension, because the Web SDK publishes every `*.json`
file in a project.

Two lines in `Program.cs` register and mount it. `init` prints them and does not
edit your startup code:

```csharp
builder.Services.AddTrout(builder.Configuration);   // policies must exist before Build()
// ...
app.MapTrout("/trout");
```

Both extension methods live in the framework's namespaces, so no `using` is
needed. The pages are Razor components returned by minimal API endpoints
(`RazorComponentResult`) and rendered statically on the server, with inline
styles. The host needs no static files, no node build and no changes to its own
Razor Pages or MVC setup, and the board mounts at any prefix.

## Configuration

The scaffold reads a connection string by *name* and never holds the secret:

```json
{
  "Trout": {
    "ConnectionStringName": "TroutDb",
    "AppSlug": "acme",
    "BoardSlug": "default",
    "DeploymentLabel": "sam-laptop",
    "AuthorizationPolicy": "TroutViewer",
    "PrivilegedPolicy": "TroutApprover",
    "AuthScheme": "entra",
    "Claims": {
      "ExternalId": "http://schemas.microsoft.com/identity/claims/objectidentifier",
      "DisplayName": "name",
      "Email": "preferred_username",
      "Role": "http://schemas.microsoft.com/ws/2008/06/identity/claims/role"
    },
    "ApproverRole": "Trout.Approver",
    "ApproverAllowlist": [],
    "Attachments": { "Enabled": true, "MaxBytes": 4194304, "ContentTypes": [] },
    "Branding": { "LogoUrl": "", "LogoUrlDark": "", "AccentColor": "", "BackLink": { "Text": "", "Href": "" } }
  }
}
```

Optional keys that `init` does not write: `StatusLabels` (display labels by
canonical status), `ColumnOrder`, `ClosedDays` (how long done and cancelled work
stays on the board, default 30) and `PollSeconds` (default 60; 0 turns polling
off). An empty `ContentTypes` means Trout's own allowlist.

- **The secret goes in user-secrets locally** (`ConnectionStrings:TroutDb`), and
  in your host's app settings or a key vault when deployed. Trout only ever asks
  configuration for the name, so moving to a vault later changes a configuration
  provider and no code. An app that already keeps connection strings in a
  committed settings file can put `TroutDb` there too. That is the host's call to
  make knowingly: `init` never writes the secret there, and it will keep
  recommending user-secrets.
- **`DeploymentLabel` is explicit** (`production`, `staging`, `sam-laptop`),
  because machine names and generated ids churn. It is what lets `/trout:status`
  report each deployment's version separately.
- **The section is written once.** A key added by a newer build is not written into
  an existing section. Every key has a default, and the scaffold ends by printing
  the keys your section is missing, ready to paste.
- **`TroutViewer` and `TroutApprover` are only defaults.** They are registered only
  if the host has not already registered policies with those names.

Trout never stops the host from starting. If the database is unreachable or the
app is not registered, that is logged and the board shows a 503 page explaining
it. State and skew are re-read every five minutes.

## Getting to the board

Mounting the endpoints does not give anyone a way to find them. `/trout:init` asks
how people will get to the board: a menu item in the app's main navigation (the
recommended option), a link on a page they choose, or no link. For a menu item or
a link, Claude edits the app's own layout to match its existing entries and shows
the diff. Those files belong to the app, so re-scaffolding never undoes the change.

Label the menu entry "Trout" rather than "Tasks", so people know which tool they
are looking at.

## The auth seam

Most apps need no code, because config-driven claim mapping covers plain Entra ID.
Three things stay app-specific, which is why the seam exists:

| Concern | Why it varies |
| --- | --- |
| Stable identity claim | Entra gives `oid`; other schemes give something else |
| Privileged actions | The role or group claim differs per app |
| Board visibility | Some boards should not be visible to everyone |

```csharp
public interface ITroutUserResolver
{
    TroutPrincipal Resolve(ClaimsPrincipal user);
}

public record TroutPrincipal(
    string AuthScheme, string ExternalId,
    string DisplayName, string? Email, bool IsPrivileged);
```

`Trout/App/AppTroutUserResolver.cs` starts as the config-driven default. Override
`Resolve` when the app's users are not plain Entra. People are upserted into
`trout_principals` on `(app_id, auth_scheme, external_id)`, with the display name
snapshotted. One person signing in two ways therefore does not collide, and a
rename does not fork the row.

If the host's OIDC handler sets `MapInboundClaims = false`, claims keep their short
names (`oid`, `name`, `preferred_username`, `roles`). `init` detects this and
writes the short names into `Claims`.

### Privileged access

Approve, request changes and reopen are gated on an **app role**, `Trout.Approver`
by default. A plugin cannot create that role: adding it to an app registration is
a change in your identity provider, not in the repo. So `/trout:init` does what it
can:

1. It writes the role value into config and prints the app-role JSON to paste into
   the app registration.
2. It writes an allowlist (`ApproverAllowlist`), empty by default, matched by
   external id or email. If the role claim is absent, privileged actions fall back
   to the allowlist, so the board is usable on the day it is installed. With both
   empty, privileged actions are unavailable and the page says why.
3. Every app deployment reports which claim it checks and when it last saw it
   arrive, and `/trout:status` turns that into an ok or FIX line, so a
   misconfiguration shows up at install rather than at the first approval.

### Every login path must produce a signed-in user

The endpoints authorise `HttpContext.User`. A login that only writes session
state leaves the user anonymous to Trout, and the symptom is not a 401 but a loop:
`/trout` redirects to the login page, which sees the session, decides the user is
already in, and sends them to the start page. No resolver can fix this. The fix
belongs in the host:

- Have the legacy login also sign in to the cookie scheme, with an identity whose
  `AuthenticationType` names the scheme (for example `legacy`) and that expires
  with the session.
- Map that identity in `AppTroutUserResolver` to its own `AuthScheme`, with the
  app's user id as `ExternalId`. Such users often have no email or roles, so they
  become privileged only through allowlist entries such as `legacy:<user id>`.
- Let the login pages honour a local `ReturnUrl` when the user already holds the
  cookie, so they come back to `/trout`.

`/trout:init` checks each login path for this and lists any gap in its "still to
do in the host app" output.

## Database logins and grants

Use two runtime logins, one for the app and one for the agent, plus an admin login
that is used only to create or migrate the schema.

- Both runtime logins get `SELECT`, `INSERT` and `UPDATE` on the `trout_` tables,
  `SELECT` alone on `trout_meta` and `trout_migrations`, and no DDL.
- The app's login also gets `DELETE` on `trout_attachment_content`, and nothing
  else. Removing an attachment hard-deletes its bytes, which is the only delete
  Trout ever does.

`/trout:grants` generates the script from the tables the migrations create:

```bash
node scripts/trout.mjs grants --login trout_app --kind app            # print
node scripts/trout.mjs grants --login trout_app --kind app --apply    # apply
node scripts/trout.mjs grants --check --kind app --connection "<app connection string>"
```

Without the delete grant the board still uploads and downloads. Only removal is
refused, with a notice on the page and a log line naming the missing grant.

## Branding

The board renders its own document and does not use the host's layout, so it looks
the same in every app and its CSS cannot clash with the host's. The host brands it
through `Trout:Branding`:

- `LogoUrl`, and `LogoUrlDark` for a logo whose wordmark disappears on the dark
  theme. Only paths inside the host app or http(s) URLs are accepted, so a
  `javascript:` URL is refused.
- `AccentColor`. It is lightened or darkened until it clears 4.5:1 against both
  themes' backgrounds, then re-emitted as hex the code computed. The raw configured
  string never reaches the stylesheet.
- `BackLink`, so there is a way back into the app other than the browser's back
  button.

Every field is optional. With none set, the board still looks like Trout.

## Upgrading a host

```bash
node scripts/trout.mjs upgrade --dry-run   # what would change
node scripts/trout.mjs upgrade             # or /trout:upgrade
```

- Untouched generated files are regenerated. A file edited locally is refused and
  left exactly as it is, and the command **exits 3** naming it. Move the edit into
  `Trout/App/`, restore the file and run it again.
- While any file is refused, the manifest keeps the version the files are really on
  and records the version the run was trying to reach. The next run leads with
  that.
- A file the new build no longer generates is named on every run until you delete
  it, because a stale `.cs` file in a web project is still compiled.
- The upgrade reads the database and never writes to it. If the new build needs a
  newer schema, it says so, and `/trout:migrate` is a separate, confirmed step.
- New `appsettings` keys and new grants are reported, not applied.
