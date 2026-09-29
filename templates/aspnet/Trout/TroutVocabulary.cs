using System;
using System.Collections.Generic;
using System.Linq;

namespace Trout.AspNetCore;

/// <summary>What this scaffold was generated from. The database is still the authority.</summary>
public static class TroutVersion
{
    public const string Plugin = "{{PLUGIN_VERSION}}";
    public const int Schema = {{SCHEMA_VERSION}};

    /// <summary>Numeric, part by part: 0.10.0 is newer than 0.9.0.</summary>
    public static int Compare(string a, string b)
    {
        static int[] Parts(string v) => (v ?? "").Split('.').Select(p => int.TryParse(p, out var n) ? n : 0).ToArray();
        var pa = Parts(a);
        var pb = Parts(b);
        for (var i = 0; i < Math.Max(pa.Length, pb.Length); i++)
        {
            var d = (i < pa.Length ? pa[i] : 0) - (i < pb.Length ? pb[i] : 0);
            if (d != 0) return d < 0 ? -1 : 1;
        }
        return 0;
    }
}

/// <summary>
/// The fixed canonical vocabulary. Display labels and column order are app
/// config, not data. A value outside these lists is rendered raw and the row is
/// left alone: an older scaffold will meet newer values, and must never throw.
/// </summary>
public static class TroutStatuses
{
    public const string Backlog = "backlog";
    public const string NeedsTriage = "needs_triage";
    public const string Todo = "todo";
    public const string InProgress = "in_progress";
    public const string Blocked = "blocked";
    public const string InReview = "in_review";
    public const string Done = "done";
    public const string Cancelled = "cancelled";

    public static readonly IReadOnlyList<string> All = new[]
    {
        Backlog, NeedsTriage, Todo, InProgress, Blocked, InReview, Done, Cancelled,
    };

    public static readonly IReadOnlyList<string> DefaultColumns = new[]
    {
        Backlog, Todo, InProgress, Blocked, InReview, Done, Cancelled,
    };

    public static readonly IReadOnlyList<string> Closed = new[] { Done, Cancelled };

    public static readonly IReadOnlyList<string> Priorities = new[] { "none", "low", "medium", "high", "urgent" };

    private static readonly Dictionary<string, string> DefaultLabels = new(StringComparer.OrdinalIgnoreCase)
    {
        [Backlog] = "Backlog",
        [NeedsTriage] = "Needs triage",
        [Todo] = "To do",
        [InProgress] = "In progress",
        [Blocked] = "Blocked",
        [InReview] = "In review",
        [Done] = "Done",
        [Cancelled] = "Cancelled",
    };

    public static bool IsKnown(string? status) => status is not null && All.Contains(status);

    /// <summary>The configured label, the default one, or the raw string for a value this build does not know.</summary>
    public static string Label(string status, TroutOptions options) =>
        options.StatusLabels.TryGetValue(status, out var custom) && !string.IsNullOrWhiteSpace(custom) ? custom
        : DefaultLabels.TryGetValue(status, out var label) ? label
        : status;

    /// <summary>Configured order, with anything it leaves out appended, and needs_triage never a column.</summary>
    public static IReadOnlyList<string> Columns(TroutOptions options)
    {
        var configured = options.ColumnOrder.Where(IsKnown).Where(s => s != NeedsTriage).Distinct().ToList();
        if (configured.Count == 0) return DefaultColumns;
        return configured.Concat(DefaultColumns.Where(s => !configured.Contains(s))).ToList();
    }
}

/// <summary>
/// Deployment environments, which are the one vocabulary this board does not own:
/// an app names its own, and how far along the pipeline each one is arrives as
/// pipeline_rank on the row, written by the agent from the project's trout
/// config. So nothing here has a list of environments in it - only how to say one
/// out loud, and which status means the work is actually there.
/// </summary>
public static class TroutEnvironments
{
    /// <summary>The one status that counts towards the badge: a failed or rolled-back deploy is history.</summary>
    public const string Deployed = "deployed";

    /// <summary>"pre_prod" as "Pre prod". Whatever an app calls its environments, this renders it.</summary>
    public static string Label(string? environment)
    {
        var name = (environment ?? "").Replace('_', ' ').Replace('-', ' ').Trim();
        if (name.Length == 0) return "";
        return char.ToUpperInvariant(name[0]) + name[1..];
    }

    /// <summary>Where a release has got to in one environment, in words. An unknown value is shown raw.</summary>
    public static string StatusLabel(string status) =>
        status switch
        {
            "pending" => "not yet deployed",
            "deploying" => "deploying",
            Deployed => "deployed",
            "failed" => "deploy failed",
            "rolled_back" => "rolled back",
            _ => status,
        };
}
