using System;
using System.Globalization;
using System.Linq;

namespace Trout.AspNetCore;

/// <summary>Formatting for the pages. Everything here tolerates values it does not recognise.</summary>
public static class TroutText
{
    public static string When(DateTime utc) =>
        utc.ToString("d MMM yyyy, HH:mm 'UTC'", CultureInfo.InvariantCulture);

    public static string Day(DateTime utc) =>
        utc.ToString(utc.Year == DateTime.UtcNow.Year ? "d MMM" : "d MMM yyyy", CultureInfo.InvariantCulture);

    public static string Iso(DateTime utc) => utc.ToString("yyyy-MM-ddTHH:mm:ssZ", CultureInfo.InvariantCulture);

    public static string Ago(DateTime utc)
    {
        var span = DateTime.UtcNow - utc;
        if (span < TimeSpan.FromMinutes(1)) return "just now";
        if (span < TimeSpan.FromHours(1)) return $"{(int)span.TotalMinutes}m ago";
        if (span < TimeSpan.FromDays(1)) return $"{(int)span.TotalHours}h ago";
        if (span < TimeSpan.FromDays(30)) return $"{(int)span.TotalDays}d ago";
        return Day(utc);
    }

    public static string Bytes(long n) =>
        n < 1024 ? $"{n} B" : n < 1024 * 1024 ? $"{n / 1024.0:0.#} KB" : $"{n / (1024.0 * 1024):0.#} MB";

    public static string Priority(string p) =>
        p switch
        {
            "none" => "No priority",
            "low" => "Low",
            "medium" => "Medium",
            "high" => "High",
            "urgent" => "Urgent",
            _ => p,
        };

    /// <summary>
    /// The badge: "production, 12 Sep" - the furthest environment this work has
    /// reached, and when it got there. Exactly what a stakeholder opens the board
    /// to find out.
    /// </summary>
    public static string Deployment(TroutDeployment d) =>
        d.DeployedAt is { } at
            ? $"{TroutEnvironments.Label(d.Environment)}, {Day(at)}"
            : TroutEnvironments.Label(d.Environment);

    /// <summary>One environment of a release, as a line on the task page.</summary>
    public static string ReleaseEnvironment(TroutReleaseEnvironment e) =>
        e.Status == TroutEnvironments.Deployed && e.DeployedAt is { } at
            ? $"{TroutEnvironments.Label(e.Environment)}, {Day(at)}"
            : $"{TroutEnvironments.Label(e.Environment)}: {TroutEnvironments.StatusLabel(e.Status)}";

    /// <summary>A CSS-safe token for a raw enum value: known values keep their name, anything else is "other".</summary>
    public static string Token(string value, System.Collections.Generic.IReadOnlyList<string> known) =>
        known.Contains(value) ? value.Replace('_', '-') : "other";

    public static string Actor(TroutEvent e) =>
        e.ActorType switch
        {
            "agent" => "Agent",
            "system" => "Trout",
            _ => e.ActorName ?? "Someone",
        };

    /// <summary>One line of plain history, or null for an event not worth a line (reordering within a column).</summary>
    public static string? Describe(TroutEvent e, TroutTaskDetail task, TroutPageContext page)
    {
        string Person(string? id) => id is null ? "nobody" : task.People.GetValueOrDefault(id, id);
        string Status(string? s) => s is null ? "nothing" : page.StatusLabel(s);

        return e.Field switch
        {
            "created" => $"created this in {Status(e.NewValue)}",
            "status" => $"moved this from {Status(e.OldValue)} to {Status(e.NewValue)}",
            "priority" => $"set priority to {Priority(e.NewValue ?? "none")}",
            "assignee" => e.NewValue is null ? $"unassigned {Person(e.OldValue)}" : $"assigned this to {Person(e.NewValue)}",
            "label" => e.NewValue is null ? $"removed the label {e.OldValue}" : $"added the label {e.NewValue}",
            "title" => $"renamed this to “{e.NewValue}”",
            "description" => "edited the description",
            "due_at" => e.NewValue is null ? "cleared the due date"
                : DateTime.TryParse(e.NewValue, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out var due)
                    ? $"set the due date to {Day(due)}" : $"set the due date to {e.NewValue}",
            "comment" => "commented",
            // "duplicates ACME-3", written on both tasks with each side's own
            // wording, so the history reads from whichever one you opened.
            "link" => e.NewValue is null
                ? $"removed the link: {LinkPhrase(e.OldValue)}"
                : $"linked this: {LinkPhrase(e.NewValue)}",
            "attachment" => e.NewValue is null ? $"removed the attachment {e.OldValue}" : $"attached {e.NewValue}",
            "release" => $"put this in release {e.NewValue}",
            // No new value means the work came back out again - a rollback, or a
            // redeploy that failed. The badge drops when that happens, and this
            // is the line that says why.
            "deployment" => e.NewValue is null
                ? $"took this back out of {TroutEnvironments.Label(e.OldValue)}"
                : $"shipped this to {TroutEnvironments.Label(e.NewValue)}",
            "sort_order" => null,
            "custom_fields" => "changed the custom fields",
            _ => $"changed {e.Field.Replace('_', ' ')}",
        };
    }

    /// <summary>"blocked_by ACME-3" as "blocked by ACME-3". An unknown link type is read raw, like any other.</summary>
    private static string LinkPhrase(string? value) =>
        string.IsNullOrWhiteSpace(value) ? "a task" : value.Replace('_', ' ');
}
