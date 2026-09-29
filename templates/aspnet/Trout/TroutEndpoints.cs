using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Antiforgery;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Http.HttpResults;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Trout.AspNetCore;
using Trout.AspNetCore.Components;

// In the framework's namespace so Program.cs needs no using for it.
namespace Microsoft.AspNetCore.Builder;

public static class TroutEndpointRouteBuilderExtensions
{
    /// <summary>
    /// Mount the board under <paramref name="prefix"/>: <c>app.MapTrout("/trout");</c>
    ///
    /// Every endpoint requires Trout:AuthorizationPolicy and is scoped to this
    /// app's rows. The actions people may take - file, comment, cancel, approve,
    /// request changes, reopen, and attaching or removing a file - are POSTs from
    /// ordinary forms, so the board works with no JavaScript at all.
    /// </summary>
    public static RouteGroupBuilder MapTrout(this IEndpointRouteBuilder endpoints, string prefix = "/trout")
    {
        if (endpoints.ServiceProvider.GetService<TroutState>() is null)
        {
            throw new InvalidOperationException(
                "app.MapTrout needs builder.Services.AddTrout(builder.Configuration) in Program.cs first.");
        }
        var options = endpoints.ServiceProvider.GetRequiredService<IOptions<TroutOptions>>().Value;
        var mount = "/" + prefix.Trim('/');

        var group = endpoints.MapGroup(mount)
            .RequireAuthorization(options.AuthorizationPolicy)
            .ExcludeFromDescription();

        group.MapGet("/", (HttpContext http, IOptionsMonitor<TroutOptions> o) =>
            Results.Redirect($"{BasePath(http, mount)}/{Uri.EscapeDataString(o.CurrentValue.BoardSlug)}"));

        group.MapGet("/{board}", (HttpContext http, string board) => TroutHandlers.BoardAsync(http, BasePath(http, mount), board));

        group.MapGet("/{board}/tasks/{key}", (HttpContext http, string board, string key) =>
            TroutHandlers.TaskAsync(http, BasePath(http, mount), board, key));

        // Filing is the one action that needs a board: everything else already has
        // a task, and a task knows which board it is on.
        group.MapPost("/{board}/tasks", (HttpContext http, string board) =>
            TroutHandlers.CreateAsync(http, BasePath(http, mount), board));

        group.MapPost("/tasks/{key}/comments", (HttpContext http, string key) =>
            TroutHandlers.ActAsync(http, BasePath(http, mount), key, "comment"));

        foreach (var action in new[] { "cancel", "approve", "request-changes", "reopen" })
        {
            var name = action;
            group.MapPost($"/tasks/{{key}}/{name}", (HttpContext http, string key) =>
                TroutHandlers.ActAsync(http, BasePath(http, mount), key, name));
        }

        // Attachments. The upload sets its own body-size limit per request from
        // Trout:Attachments:MaxBytes, rather than at map time, so raising the cap in
        // configuration takes effect without a restart.
        group.MapPost("/tasks/{key}/attachments", (HttpContext http, string key) =>
            TroutHandlers.AttachAsync(http, BasePath(http, mount), key));

        group.MapGet("/attachments/{id}", (HttpContext http, string id) =>
            TroutHandlers.DownloadAsync(http, BasePath(http, mount), id));

        group.MapPost("/attachments/{id}/delete", (HttpContext http, string id) =>
            TroutHandlers.RemoveAttachmentAsync(http, BasePath(http, mount), id));

        return group;
    }

    private static string BasePath(HttpContext http, string mount) => $"{http.Request.PathBase}{mount}";
}

internal static class TroutHandlers
{
    private const int MaxTitle = 400;
    private const int MaxText = 20000;

    public static async Task<IResult> BoardAsync(HttpContext http, string basePath, string boardSlug)
    {
        var (page, board, problem) = await PrepareAsync(http, basePath, boardSlug);
        if (problem is not null) return problem;
        var repo = http.RequestServices.GetRequiredService<TroutRepository>();
        var contents = await repo.ListBoardTasksAsync(page!.App.AppId, board!.BoardId, page.Snapshot.SchemaVersion, http.RequestAborted);

        NoStore(http);
        return new RazorComponentResult<TroutBoardPage>(new { View = TroutBoardView.Build(page, board, contents) });
    }

    public static async Task<IResult> TaskAsync(HttpContext http, string basePath, string boardSlug, string taskKey)
    {
        var (page, board, problem) = await PrepareAsync(http, basePath, boardSlug);
        if (problem is not null) return problem;
        var repo = http.RequestServices.GetRequiredService<TroutRepository>();
        var task = await repo.GetTaskAsync(page!.App.AppId, board!.BoardId, taskKey, page.Snapshot.SchemaVersion, http.RequestAborted);
        if (task is null)
        {
            return Problem(page.BasePath, StatusCodes.Status404NotFound, "No such task",
                $"There is no task {taskKey} on {board.Name}.", page);
        }

        NoStore(http);
        return new RazorComponentResult<TroutTaskPage>(new { View = new TroutTaskView(page, board, task) });
    }

    // ----------------------------------------------------------- human actions --
    // Each one validates the form token, does one thing, and redirects with a code
    // saying what happened (303, so a refresh does not repeat the action). The code
    // is a name from a fixed list rather than a message, because it comes back
    // through the URL, where a stranger could put anything.

    public static async Task<IResult> CreateAsync(HttpContext http, string basePath, string boardSlug)
    {
        var (page, board, problem) = await PrepareAsync(http, basePath, boardSlug);
        if (problem is not null) return problem;

        var form = await ValidatedFormAsync(http);
        if (form is null) return Back(page!.BoardHref(boardSlug), "failed");
        if (!page!.CanWrite) return Back(page.BoardHref(boardSlug), Blocked(page));

        if (Overlong(form, "title", MaxTitle) || Overlong(form, "description", MaxText))
        {
            return Back(page.BoardHref(boardSlug), "too-long");
        }
        var title = Text(form, "title", MaxTitle);
        if (title is null) return Back(page.BoardHref(boardSlug), "needs-title");
        var description = Text(form, "description", MaxText);

        return await GuardedAsync(http, page.BoardHref(boardSlug), async repo =>
        {
            var key = await repo.CreateTaskAsync(
                page.App.AppId, board!.BoardId, title, description, page.Viewer.PrincipalId!, http.RequestAborted);
            // Onto the task they just filed, rather than back to a board of 40 cards.
            return Back(page.TaskHref(boardSlug, key), "filed");
        });
    }

    public static async Task<IResult> ActAsync(HttpContext http, string basePath, string taskKey, string action)
    {
        var (page, problem) = await ResolveAsync(http, basePath);
        if (problem is not null) return problem;

        var repo = http.RequestServices.GetRequiredService<TroutRepository>();
        var task = await repo.FindTaskByKeyAsync(page!.App.AppId, taskKey, http.RequestAborted);
        if (task is null)
        {
            return Problem(basePath, StatusCodes.Status404NotFound, "No such task",
                $"There is no task {taskKey} in {page.App.Name}, or its key is on more than one board.", page);
        }
        var here = page.TaskHref(task.BoardSlug, task.TaskKey);

        var form = await ValidatedFormAsync(http);
        if (form is null) return Back(here, "failed");
        if (!page.CanWrite) return Back(here, Blocked(page));

        var note = Text(form, "body", MaxText);
        if (Overlong(form, "body", MaxText)) return Back(here, "too-long");

        // Commenting is allowed whatever the status says, including a value this
        // build does not recognise: it is how somebody asks for what the board will
        // not let them do, so it must not be the thing that is unavailable.
        if (action == "comment")
        {
            if (note is null) return Back(here, "needs-comment");
            return await GuardedAsync(http, here, async r =>
            {
                await r.AddCommentAsync(page.App.AppId, task.TaskId, page.Viewer.PrincipalId!, note, http.RequestAborted);
                return Back(here, "commented");
            });
        }

        if (!TroutStatuses.IsKnown(task.Status)) return Back(here, "unknown-status");

        var (from, to, privileged, needsNote, done) = action switch
        {
            "cancel" => (Open(), TroutStatuses.Cancelled, false, false, "cancelled"),
            "approve" => (Only(TroutStatuses.InReview), TroutStatuses.Done, true, false, "approved"),
            "request-changes" => (Only(TroutStatuses.InReview), TroutStatuses.InProgress, true, true, "changes-requested"),
            "reopen" => (TroutStatuses.Closed.ToArray(), TroutStatuses.Todo, true, false, "reopened"),
            _ => (Array.Empty<string>(), "", false, false, ""),
        };
        if (to.Length == 0) return Back(here, "failed");
        if (privileged && !page.CanApprove) return Back(here, "not-privileged");
        if (needsNote && note is null) return Back(here, "needs-body");

        return await GuardedAsync(http, here, async r =>
        {
            var blockedBy = await r.ChangeStatusAsync(
                page.App.AppId, task.TaskId, from, to, page.Viewer.PrincipalId!, note, http.RequestAborted);
            return Back(here, blockedBy switch
            {
                null => done,
                "missing" => "gone",
                _ => "wrong-status",
            });
        });
    }

    // ------------------------------------------------------------ attachments --
    // The bytes live in the database, so the cap is a real one. It is enforced three
    // times over, each cheaper than the one after it: the request body size, so a
    // large upload is cut off rather than buffered; the posted file's own length;
    // and the copy into memory, which stops at the cap whatever the length claimed.
    //
    // An upload is held in memory up to the cap - one byte[] per upload in flight,
    // at most cap bytes, and ASP.NET has already buffered the multipart body to
    // disk before that. At the 4 MB default that is not worth avoiding, and it is
    // what lets the insert be one parameterised statement in the same transaction
    // as the metadata row and the event. Downloads are the half that streams, and
    // the spec's streaming rule is about them. Raising the cap a long way - tens of
    // megabytes, or an app where uploads arrive together - is the point at which
    // this should change: read the posted stream straight into the parameter with
    // a SqlParameter over a Stream, or stop putting bytes in the database at all,
    // which is what storage_kind on trout_attachments is for.

    public static async Task<IResult> AttachAsync(HttpContext http, string basePath, string taskKey)
    {
        var (page, problem) = await ResolveAsync(http, basePath);
        if (problem is not null) return problem;

        var repo = http.RequestServices.GetRequiredService<TroutRepository>();
        var task = await repo.FindTaskByKeyAsync(page!.App.AppId, taskKey, http.RequestAborted);
        if (task is null)
        {
            return Problem(basePath, StatusCodes.Status404NotFound, "No such task",
                $"There is no task {taskKey} in {page.App.Name}, or its key is on more than one board.", page);
        }
        var here = page.TaskHref(task.BoardSlug, task.TaskKey);
        var options = page.Options;
        if (!options.Attachments.Enabled) return Back(here, "attachments-off");

        var cap = TroutAttachments.MaxBytes(options);
        var limit = (long)cap + TroutAttachments.Envelope;
        if (http.Features.Get<IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } size)
        {
            size.MaxRequestBodySize = limit;
        }
        if (http.Request.ContentLength > limit) return Back(here, "too-big");

        IFormCollection? form;
        try
        {
            form = await ValidatedFormAsync(http);
        }
        catch (BadHttpRequestException)
        {
            // The body ran past the limit, or stopped in the middle of the envelope.
            return Back(here, "too-big");
        }
        if (form is null) return Back(here, "failed");
        if (!page.CanWrite) return Back(here, Blocked(page));

        var file = form.Files.GetFile("file") ?? form.Files.FirstOrDefault();
        if (file is null || file.Length == 0) return Back(here, "needs-file");
        if (file.Length > cap) return Back(here, "too-big");
        if (!TroutAttachments.IsAllowed(options, file.ContentType)) return Back(here, "wrong-type");

        byte[]? content;
        await using (var stream = file.OpenReadStream())
        {
            content = await ReadCappedAsync(stream, cap, http.RequestAborted);
        }
        if (content is null || content.Length == 0) return Back(here, content is null ? "too-big" : "needs-file");

        return await GuardedAsync(http, here, async r =>
        {
            await r.AddAttachmentAsync(
                page.App.AppId, task.TaskId, file.FileName, file.ContentType, content,
                page.Viewer.PrincipalId!, http.RequestAborted);
            return Back(here, "attached");
        });
    }

    /// <summary>
    /// The file itself. Scoped to this app, checked against the board's visibility
    /// policy like the pages are, and always served as an attachment with nosniff -
    /// nothing a person uploads renders inside the host app's origin.
    /// </summary>
    public static async Task<IResult> DownloadAsync(HttpContext http, string basePath, string attachmentId)
    {
        var (page, problem) = await ResolveAsync(http, basePath);
        if (problem is not null) return problem;

        var repo = http.RequestServices.GetRequiredService<TroutRepository>();
        var found = await repo.FindAttachmentAsync(page!.App.AppId, attachmentId, http.RequestAborted);
        if (found is null || found.DeletedAt is not null)
        {
            return Problem(basePath, StatusCodes.Status404NotFound, "No such file",
                "That attachment is not on this board, or it has been removed.", page);
        }
        if (!string.IsNullOrWhiteSpace(found.VisibilityPolicy))
        {
            var authz = http.RequestServices.GetRequiredService<IAuthorizationService>();
            if (!await Allowed(authz, http, found.VisibilityPolicy!))
            {
                return Problem(basePath, StatusCodes.Status403Forbidden, "This board is restricted",
                    $"{found.Filename} is attached to a task on a board only the "
                    + $"\"{found.VisibilityPolicy}\" policy admits.", page);
            }
        }
        return new AttachmentResult(page.App.AppId, attachmentId);
    }

    /// <summary>
    /// Removing a file: the person who attached it, or a privileged person. The
    /// metadata row is soft-deleted and the bytes are deleted outright, so the
    /// history still says a file was attached and then removed, by whom and when.
    /// </summary>
    public static async Task<IResult> RemoveAttachmentAsync(HttpContext http, string basePath, string attachmentId)
    {
        var (page, problem) = await ResolveAsync(http, basePath);
        if (problem is not null) return problem;

        var repo = http.RequestServices.GetRequiredService<TroutRepository>();
        var found = await repo.FindAttachmentAsync(page!.App.AppId, attachmentId, http.RequestAborted);
        if (found is null)
        {
            return Problem(basePath, StatusCodes.Status404NotFound, "No such file",
                "That attachment is not on this board.", page);
        }
        var here = page.TaskHref(found.BoardSlug, found.TaskKey);

        var form = await ValidatedFormAsync(http);
        if (form is null) return Back(here, "failed");
        if (!page.CanWrite) return Back(here, Blocked(page));
        if (found.DeletedAt is not null) return Back(here, "attachment-gone");

        var mine = found.UploadedById is not null && found.UploadedById == page.Viewer.PrincipalId;
        if (!mine && !page.CanApprove) return Back(here, "not-yours");

        return await GuardedAsync(http, here, async r =>
        {
            var refused = await r.DeleteAttachmentAsync(
                page.App.AppId, attachmentId, page.Viewer.PrincipalId!, http.RequestAborted);
            return Back(here, refused is null ? "detached" : "attachment-gone");
        });
    }

    /// <summary>The posted bytes, or null once they pass the cap. Nothing beyond it is kept.</summary>
    private static async Task<byte[]?> ReadCappedAsync(Stream stream, int cap, CancellationToken ct)
    {
        using var buffer = new MemoryStream();
        var chunk = new byte[81920];
        while (true)
        {
            var read = await stream.ReadAsync(chunk.AsMemory(), ct);
            if (read <= 0) return buffer.ToArray();
            if (buffer.Length + read > cap) return null;
            buffer.Write(chunk, 0, read);
        }
    }

    /// <summary>
    /// The bytes, streamed straight from the reader to the response: sequential
    /// access on the way out of the database and no array in between, so a file at
    /// the cap does not become a 4 MB allocation per download.
    /// </summary>
    private sealed class AttachmentResult : IResult
    {
        private readonly string _appId;
        private readonly string _attachmentId;

        public AttachmentResult(string appId, string attachmentId)
        {
            _appId = appId;
            _attachmentId = attachmentId;
        }

        public async Task ExecuteAsync(HttpContext http)
        {
            var options = http.RequestServices.GetRequiredService<IOptionsMonitor<TroutOptions>>().CurrentValue;
            var repo = http.RequestServices.GetRequiredService<TroutRepository>();
            var found = await repo.ReadAttachmentAsync(_appId, _attachmentId, async file =>
            {
                var response = http.Response;
                // The declared type is re-checked here rather than trusted from the
                // row: an older build may have stored one this app no longer accepts.
                response.ContentType = TroutAttachments.ServeAs(options, file.ContentType);
                response.ContentLength = file.SizeBytes;
                response.Headers.ContentDisposition = TroutAttachments.Disposition(file.Filename);
                response.Headers.XContentTypeOptions = "nosniff";
                response.Headers.CacheControl = "no-store";
                await file.Content.CopyToAsync(response.Body, http.RequestAborted);
            }, http.RequestAborted);

            // Metadata with no content row: the bytes were moved or removed under it.
            if (!found && !http.Response.HasStarted) http.Response.StatusCode = StatusCodes.Status404NotFound;
        }
    }

    /// <summary>Everything still open: dead work should not have to wait for a session to be cancelled.</summary>
    private static string[] Open() => TroutStatuses.All.Where(s => !TroutStatuses.Closed.Contains(s)).ToArray();

    private static string[] Only(string status) => new[] { status };

    /// <summary>Why a write was not offered, when the page thought it was.</summary>
    private static string Blocked(TroutPageContext page) =>
        page.Snapshot.Writable ? "no-principal" : "not-writable";

    /// <summary>
    /// A write, with the database's own refusals turned into a notice rather than a
    /// 500. Nothing partial can survive one: every action is a single transaction.
    /// </summary>
    private static async Task<IResult> GuardedAsync(HttpContext http, string here, Func<TroutRepository, Task<IResult>> write)
    {
        try
        {
            return await write(http.RequestServices.GetRequiredService<TroutRepository>());
        }
        catch (TroutPermissionException e)
        {
            // A right the app's login was never granted. Nothing partial survives it,
            // and the log carries the grant the database is asking for.
            http.RequestServices.GetRequiredService<ILoggerFactory>()
                .CreateLogger("Trout.AspNetCore").LogError(e, "trout: {Message}", e.Message);
            return Back(here, "no-grant");
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            http.RequestServices.GetRequiredService<ILoggerFactory>()
                .CreateLogger("Trout.AspNetCore").LogWarning(e, "trout: a board action failed");
            return Back(here, "failed");
        }
    }

    // --------------------------------------------------------------- the forms --

    /// <summary>
    /// The posted form once its antiforgery token checks out, or null. The board is
    /// a cookie-authenticated page that takes POSTs, so without the token another
    /// site could file, comment or cancel as whoever is signed in.
    /// </summary>
    private static async Task<IFormCollection?> ValidatedFormAsync(HttpContext http)
    {
        if (!http.Request.HasFormContentType) return null;
        try
        {
            await http.RequestServices.GetRequiredService<IAntiforgery>().ValidateRequestAsync(http);
        }
        catch (AntiforgeryValidationException)
        {
            return null;
        }
        return await http.Request.ReadFormAsync(http.RequestAborted);
    }

    private static string? Text(IFormCollection form, string field, int max)
    {
        var value = form[field].ToString().Trim();
        return value.Length == 0 || value.Length > max ? null : value;
    }

    private static bool Overlong(IFormCollection form, string field, int max) =>
        form[field].ToString().Trim().Length > max;

    private static IResult Back(string path, string code) => new SeeOther($"{path}?n={Uri.EscapeDataString(code)}");

    /// <summary>303, so the browser turns the action into a GET and a refresh cannot repeat it.</summary>
    private sealed class SeeOther : IResult
    {
        private readonly string _location;

        public SeeOther(string location) => _location = location;

        public Task ExecuteAsync(HttpContext http)
        {
            http.Response.StatusCode = StatusCodes.Status303SeeOther;
            http.Response.Headers.Location = _location;
            return Task.CompletedTask;
        }
    }

    // ------------------------------------------------------------ the preamble --

    /// <summary>The checks every page makes: database reachable, person resolvable, board exists and is visible to them.</summary>
    private static async Task<(TroutPageContext? Page, TroutBoard? Board, IResult? Problem)> PrepareAsync(
        HttpContext http, string basePath, string boardSlug)
    {
        var (page, problem) = await ResolveAsync(http, basePath);
        if (problem is not null) return (null, null, problem);

        var authz = http.RequestServices.GetRequiredService<IAuthorizationService>();
        var repo = http.RequestServices.GetRequiredService<TroutRepository>();
        var board = await repo.FindBoardAsync(page!.App.AppId, boardSlug, http.RequestAborted);
        if (board is null)
        {
            return (null, null, Problem(basePath, StatusCodes.Status404NotFound, "No such board",
                $"There is no board \"{boardSlug}\" in {page.App.Name}.", page));
        }
        if (!string.IsNullOrWhiteSpace(board.VisibilityPolicy) && !await Allowed(authz, http, board.VisibilityPolicy))
        {
            return (null, null, Problem(basePath, StatusCodes.Status403Forbidden, "This board is restricted",
                $"{board.Name} is only visible to people the \"{board.VisibilityPolicy}\" policy admits.", page));
        }
        return (page, board, null);
    }

    /// <summary>The part that does not need a board: state, the person, and what they may do.</summary>
    private static async Task<(TroutPageContext? Page, IResult? Problem)> ResolveAsync(HttpContext http, string basePath)
    {
        var services = http.RequestServices;
        var options = services.GetRequiredService<IOptionsMonitor<TroutOptions>>().CurrentValue;
        var snap = await services.GetRequiredService<TroutState>().GetAsync(http.RequestAborted);
        if (!snap.Ready)
        {
            return (null, Problem(basePath, StatusCodes.Status503ServiceUnavailable, "The board is unavailable", snap.Problem!, null));
        }

        var viewer = await services.GetRequiredService<TroutPrincipals>().CurrentAsync(http, snap);
        if (viewer is null)
        {
            return (null, Problem(basePath, StatusCodes.Status403Forbidden, "Trout could not tell who you are",
                $"You are signed in, but your sign-in carries no \"{options.Claims.ExternalId}\" claim (or \"oid\"), "
                + "which trout uses to tell people apart. This app's resolver in Trout/App/AppTroutUserResolver.cs "
                + "decides which claim that is.", null));
        }

        var authz = services.GetRequiredService<IAuthorizationService>();
        var canApprove = await Allowed(authz, http, options.PrivilegedPolicy);
        return (new TroutPageContext(
            basePath, options, snap, snap.App!, viewer, canApprove, PrivilegeNote(options, canApprove),
            TroutBranding.From(options), FormToken(http), TroutNotice.For(http.Request.Query["n"])), null);
    }

    /// <summary>
    /// Issued on every page, including the ones with no form on them: the token
    /// pairs a cookie with a field, and the cookie has to be set by the GET that
    /// rendered the form.
    /// </summary>
    private static TroutFormToken FormToken(HttpContext http)
    {
        var antiforgery = http.RequestServices.GetRequiredService<IAntiforgery>();
        var tokens = antiforgery.GetAndStoreTokens(http);
        return new TroutFormToken(tokens.FormFieldName, tokens.RequestToken ?? "");
    }

    private static async Task<bool> Allowed(IAuthorizationService authz, HttpContext http, string policy)
    {
        try
        {
            return (await authz.AuthorizeAsync(http.User, policy)).Succeeded;
        }
        catch (InvalidOperationException)
        {
            // A policy name in config or on a board row that the app never registered: deny, don't 500.
            return false;
        }
    }

    /// <summary>Says why approve and reopen are or are not available, rather than failing silently.</summary>
    private static string PrivilegeNote(TroutOptions o, bool canApprove)
    {
        if (canApprove) return "You can approve, request changes and reopen.";
        var hasRole = !string.IsNullOrWhiteSpace(o.ApproverRole);
        var hasList = o.ApproverAllowlist.Any(e => !string.IsNullOrWhiteSpace(e));
        if (!hasRole && !hasList)
        {
            return "Approve, request changes and reopen are unavailable in this app: neither Trout:ApproverRole "
                + "nor Trout:ApproverAllowlist is configured.";
        }
        return hasRole
            ? $"Approve, request changes and reopen need the {o.ApproverRole} app role"
              + (hasList ? " or a place on the approver allowlist." : ".")
            : "Approve, request changes and reopen are limited to the approver allowlist.";
    }

    private static IResult Problem(string basePath, int status, string title, string message, TroutPageContext? page) =>
        new RazorComponentResult<TroutProblemPage>(new { BasePath = basePath, Title = title, Message = message, Page = page })
        {
            StatusCode = status,
        };

    private static void NoStore(HttpContext http) => http.Response.Headers.CacheControl = "no-store";
}
