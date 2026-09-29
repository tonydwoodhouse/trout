using System;
using System.Collections.Generic;
using System.Linq;

namespace Trout.AspNetCore;

public sealed record TroutPageContext(
    string BasePath,
    TroutOptions Options,
    TroutSnapshot Snapshot,
    TroutApp App,
    TroutViewer Viewer,
    bool CanApprove,
    string PrivilegeNote,
    TroutBranding Branding,
    TroutFormToken Token,
    TroutNotice? Notice)
{
    public string BoardHref(string boardSlug) => $"{BasePath}/{Uri.EscapeDataString(boardSlug)}";

    public string TaskHref(string boardSlug, string taskKey) =>
        $"{BoardHref(boardSlug)}/tasks/{Uri.EscapeDataString(taskKey)}";

    public string ActionHref(string taskKey, string action) =>
        $"{BasePath}/tasks/{Uri.EscapeDataString(taskKey)}/{action}";

    public string AttachmentHref(string attachmentId) =>
        $"{BasePath}/attachments/{Uri.EscapeDataString(attachmentId)}";

    public string AttachmentActionHref(string attachmentId, string action) =>
        $"{AttachmentHref(attachmentId)}/{action}";

    /// <summary>Whether this viewer is offered the upload form. Existing files stay downloadable either way.</summary>
    public bool CanAttach => CanWrite && Options.Attachments.Enabled;

    public string StatusLabel(string status) => TroutStatuses.Label(status, Options);

    /// <summary>
    /// Whether this page may offer the actions at all. Below min_client_version the
    /// database refuses this build's writes, so the forms are hidden and the banner
    /// the shell already shows says why; the board stays readable.
    /// </summary>
    public bool CanWrite => Snapshot.Writable && Viewer.PrincipalId is not null;
}

/// <summary>
/// The antiforgery token for this request, rendered as a hidden field in every
/// form. The board is a cookie-authenticated page that takes POSTs, so without one
/// another site could file, comment or cancel on a signed-in person's behalf.
/// </summary>
public sealed record TroutFormToken(string FieldName, string Value);

/// <summary>
/// What just happened, carried back from an action as a code in the query string
/// and turned into text here.
///
/// A code rather than the message itself: the value comes back through the URL, so
/// anything else would be a stranger's text rendered on a signed-in person's page.
/// A code this build does not know shows nothing at all.
/// </summary>
public sealed record TroutNotice(string Level, string Text)
{
    private static readonly Dictionary<string, TroutNotice> Known = new(StringComparer.Ordinal)
    {
        ["filed"] = new("ok", "Filed. It waits in the inbox until the agent picks it up: it sets the priority, labels and assignee, then moves it onto the board or comments to say why not."),
        ["commented"] = new("ok", "Comment added. The agent reads new comments at the start of its next session."),
        ["cancelled"] = new("ok", "Cancelled."),
        ["approved"] = new("ok", "Approved, and moved to Done."),
        ["changes-requested"] = new("ok", "Sent back for changes, with your note on the task."),
        ["reopened"] = new("ok", "Reopened."),
        ["attached"] = new("ok", "Attached."),
        ["detached"] = new("ok", "Removed. The file is deleted; the history keeps the line saying it was attached and then removed."),

        ["needs-title"] = new("warn", "A task needs a title."),
        ["needs-body"] = new("warn", "Say what you want changed: requesting changes without a note leaves the agent nothing to act on."),
        ["needs-comment"] = new("warn", "A comment needs something in it."),
        ["too-long"] = new("warn", "That was too long to store. Shorten it, or attach the detail to the task instead."),
        ["not-privileged"] = new("warn", "Approving, requesting changes and reopening are reserved for privileged people."),
        ["wrong-status"] = new("warn", "That is not available from the status this task is in now: somebody else moved it while this page was open. The status below is the current one."),
        ["unknown-status"] = new("warn", "This task's status was written by a newer version of trout. This board leaves such tasks alone rather than guessing at them."),
        ["not-writable"] = new("warn", "The database is not accepting writes from this build of the board. Nothing was changed."),
        ["no-principal"] = new("warn", "Trout could not record who you are, so it did not write anything. Its database may be unreachable; try again shortly."),
        ["gone"] = new("warn", "That task is no longer on the board."),
        ["needs-file"] = new("warn", "Choose a file to attach."),
        ["too-big"] = new("warn", "That file is over this board's size cap, so nothing was stored. Attachments are kept in the task database, which is why there is a cap at all."),
        ["wrong-type"] = new("warn", "That kind of file is not accepted here. Trout:Attachments:ContentTypes says which are."),
        ["attachments-off"] = new("warn", "Attachments are turned off in this app (Trout:Attachments:Enabled)."),
        ["not-yours"] = new("warn", "A file can be removed by whoever attached it, or by a privileged person."),
        ["attachment-gone"] = new("warn", "That file has already been removed."),
        ["no-grant"] = new("warn", "The app's database login is missing a right this action needs, so nothing was changed. The app's log names the grant."),
        ["failed"] = new("warn", "That did not go through, and nothing was changed. Try again; if it keeps happening, the app's log will say why."),
    };

    public static TroutNotice? For(string? code) =>
        code is not null && Known.TryGetValue(code, out var notice) ? notice : null;
}

/// <summary>
/// One of the actions a person may take on a task, already decided: the list holds
/// what this viewer can do to this task in the status it is in now. Everything
/// else the board shows is read-only, and says so.
/// </summary>
public sealed record TroutAction(string Code, string Label, bool Primary, bool NeedsNote, string? Confirm);

public sealed record TroutColumn(string Status, string Label, IReadOnlyList<TroutTaskCard> Cards, int Hidden, bool Unknown);

public sealed record TroutBoardView(
    TroutPageContext Page,
    TroutBoard Board,
    IReadOnlyList<TroutTaskCard> Inbox,
    IReadOnlyList<TroutColumn> Columns,
    bool IsEmpty)
{
    public static TroutBoardView Build(TroutPageContext page, TroutBoard board, TroutBoardContents contents)
    {
        var byStatus = contents.Cards.GroupBy(c => c.Status).ToDictionary(g => g.Key, g => (IReadOnlyList<TroutTaskCard>)g.ToList());
        IReadOnlyList<TroutTaskCard> For(string s) => byStatus.TryGetValue(s, out var l) ? l : Array.Empty<TroutTaskCard>();
        int Total(string s) => contents.Counts.TryGetValue(s, out var n) ? n : 0;

        var columns = TroutStatuses.Columns(page.Options)
            .Select(s => new TroutColumn(s, page.StatusLabel(s), For(s), Math.Max(0, Total(s) - For(s).Count), false))
            .ToList();

        // A status this build does not recognise is rendered raw, in a column of
        // its own, and left alone - a newer client wrote it.
        foreach (var odd in byStatus.Keys.Where(s => !TroutStatuses.IsKnown(s)).OrderBy(s => s, StringComparer.Ordinal))
        {
            columns.Add(new TroutColumn(odd, odd, For(odd), 0, true));
        }

        return new TroutBoardView(page, board, For(TroutStatuses.NeedsTriage), columns, contents.Counts.Values.Sum() == 0);
    }
}

public sealed record TroutTaskView(TroutPageContext Page, TroutBoard Board, TroutTaskDetail Task)
{
    /// <summary>
    /// The actions offered on this task, in the order they are shown. Approve and
    /// request changes only from in_review, because the agent must not mark its own
    /// homework; reopen only from a closed status; cancel from anything still open,
    /// because dead work should not have to wait for a session.
    /// </summary>
    public IReadOnlyList<TroutAction> Actions()
    {
        var actions = new List<TroutAction>();
        if (!Page.CanWrite || !TroutStatuses.IsKnown(Task.Status)) return actions;

        if (Task.Status == TroutStatuses.InReview && Page.CanApprove)
        {
            actions.Add(new("approve", "Approve", true, false, null));
            actions.Add(new("request-changes", "Request changes", false, true, null));
        }
        if (TroutStatuses.Closed.Contains(Task.Status) && Page.CanApprove)
        {
            actions.Add(new("reopen", "Reopen", true, false, null));
        }
        if (!TroutStatuses.Closed.Contains(Task.Status))
        {
            actions.Add(new("cancel", "Cancel", false, false,
                "Cancel this task? It stays on the board as cancelled, and a privileged person can reopen it."));
        }
        return actions;
    }

    /// <summary>
    /// Whether this viewer may remove a file: whoever attached it, or a privileged
    /// person. Attaching is a human action, so undoing one is too - but only for the
    /// person who did it, since the bytes are deleted outright and do not come back.
    /// </summary>
    public bool CanRemove(TroutAttachmentInfo attachment) =>
        Page.CanWrite
        && (Page.CanApprove
            || (attachment.UploadedById is not null && attachment.UploadedById == Page.Viewer.PrincipalId));

    /// <summary>Why a privileged action is not offered here, or null when there is nothing to explain.</summary>
    public string? PrivilegeNote() =>
        Page.CanApprove || !Page.CanWrite ? null
        : Task.Status == TroutStatuses.InReview ? $"This is waiting for a decision. {Page.PrivilegeNote}"
        : TroutStatuses.Closed.Contains(Task.Status) ? $"Reopening is a privileged action. {Page.PrivilegeNote}"
        : null;
}
