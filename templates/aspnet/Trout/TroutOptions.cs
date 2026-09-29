using System;
using System.Collections.Generic;

namespace Trout.AspNetCore;

/// <summary>
/// The "Trout" section of the host app's configuration. Written once by
/// /trout:init into appsettings.Development.json; deployed environments set the
/// same keys however they set everything else (App Service settings, Key Vault).
/// The connection string itself is never here: only the name of one.
/// </summary>
public sealed class TroutOptions
{
    public const string SectionName = "Trout";

    /// <summary>Name under ConnectionStrings. Moving to Key Vault is a provider change, not a code change.</summary>
    public string ConnectionStringName { get; set; } = "TroutDb";

    /// <summary>Human-chosen, committed to config. The app's identity in the shared database.</summary>
    public string AppSlug { get; set; } = "";

    /// <summary>The board /trout redirects to.</summary>
    public string BoardSlug { get; set; } = "default";

    /// <summary>production, staging, sam-laptop. Explicit, because machine names churn.</summary>
    public string DeploymentLabel { get; set; } = "";

    /// <summary>Policy every trout endpoint requires. Registered as "authenticated user" unless the host defines it.</summary>
    public string AuthorizationPolicy { get; set; } = "TroutViewer";

    /// <summary>Policy for approve, request changes and reopen. Registered as "resolver says privileged" unless the host defines it.</summary>
    public string PrivilegedPolicy { get; set; } = "TroutApprover";

    /// <summary>Recorded on trout_principals so one person can be reconciled across apps.</summary>
    public string AuthScheme { get; set; } = "entra";

    public TroutClaimOptions Claims { get; set; } = new();

    /// <summary>The Entra app role value that makes someone privileged.</summary>
    public string ApproverRole { get; set; } = "Trout.Approver";

    /// <summary>
    /// External ids or emails treated as privileged when the role claim is absent,
    /// so the board is usable before anyone has touched Entra. Empty by default.
    /// </summary>
    public List<string> ApproverAllowlist { get; set; } = new();

    /// <summary>Per-app display labels for the canonical statuses. Labels only: the statuses themselves are fixed.</summary>
    public Dictionary<string, string> StatusLabels { get; set; } = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>Column order, as canonical statuses. needs_triage is always the inbox strip, never a column.</summary>
    public List<string> ColumnOrder { get; set; } = new();

    /// <summary>Done and cancelled cards older than this drop off the board (they stay on the task page).</summary>
    public int ClosedDays { get; set; } = 30;

    /// <summary>
    /// How often an idle page reloads itself, in seconds. A handful of viewers does
    /// not justify SignalR. 0 turns polling off. The page never reloads while
    /// someone is typing, so a half-written comment cannot be thrown away.
    /// </summary>
    public int PollSeconds { get; set; } = 60;

    /// <summary>The size cap and the content-type allowlist for uploads.</summary>
    public TroutAttachmentOptions Attachments { get; set; } = new();

    /// <summary>The host app's logo, accent colour and way back. Every field optional.</summary>
    public TroutBrandingOptions Branding { get; set; } = new();
}

/// <summary>
/// Attachment bytes go in the database, because no blob store is provisioned, so
/// the cap is a real one rather than a formality. Moving to blob storage later
/// changes storage_kind and nothing here.
/// </summary>
public sealed class TroutAttachmentOptions
{
    /// <summary>False hides the upload form and refuses uploads. Existing files stay downloadable.</summary>
    public bool Enabled { get; set; } = true;

    /// <summary>Per file, in bytes. 4 MB by default; 0 or less means the default.</summary>
    public int MaxBytes { get; set; } = TroutAttachments.DefaultMaxBytes;

    /// <summary>
    /// Accepted content types. Empty means <see cref="TroutAttachments.DefaultTypes"/>;
    /// entries may be exact ("image/png"), a family ("image/*") or "*/*".
    /// </summary>
    public List<string> ContentTypes { get; set; } = new();
}

/// <summary>
/// The board is its own page and does not use the host's layout, so that it looks
/// the same in every app and its CSS cannot collide with the host's. The cost is
/// that it can feel like a separate product, so the host brands it through config
/// rather than by editing templates.
/// </summary>
public sealed class TroutBrandingOptions
{
    /// <summary>Shown before the app name in the header. A path under the host app, or an https URL.</summary>
    public string? LogoUrl { get; set; }

    /// <summary>
    /// The logo to show when the viewer's system is in dark mode. Only needed by a
    /// logo that does not survive a dark background - a dark wordmark on
    /// transparency, most often. Left unset, LogoUrl is used in both themes.
    /// </summary>
    public string? LogoUrlDark { get; set; }

    /// <summary>
    /// One colour, #rgb or #rrggbb. The palette is derived from it and lightened or
    /// darkened until it passes contrast in both themes, so a brand colour that is
    /// unreadable on white does not make the board unreadable.
    /// </summary>
    public string? AccentColor { get; set; }

    /// <summary>The way back into the app. Without it, the only way out of the board is the back button.</summary>
    public TroutBackLinkOptions BackLink { get; set; } = new();
}

public sealed class TroutBackLinkOptions
{
    public string? Text { get; set; }

    public string? Href { get; set; }
}

/// <summary>
/// Which claims carry which facts. Each is tried first, then the usual
/// alternatives, so both mapped (URI) and unmapped (short) claim names work.
/// </summary>
public sealed class TroutClaimOptions
{
    public string ExternalId { get; set; } = "http://schemas.microsoft.com/identity/claims/objectidentifier";
    public string DisplayName { get; set; } = "name";
    public string Email { get; set; } = "preferred_username";
    public string Role { get; set; } = "roles";
}
