using System;
using System.Security.Claims;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Caching.Memory;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Trout.AspNetCore;

/// <summary>What the database said the last time it was asked. Immutable; replaced whole.</summary>
public sealed record TroutSnapshot(
    TroutMeta? Meta,
    TroutApp? App,
    string? Problem,
    string SkewLevel,
    bool Writable,
    string? SkewMessage,
    DateTime CheckedAt)
{
    public bool Ready => Problem is null && Meta is not null && App is not null;

    public int SchemaVersion => Meta?.SchemaVersion ?? 0;
}

/// <summary>
/// The version-skew check every client makes, and the app's identity in the
/// shared database. The database is the authority: this is re-read every few
/// minutes, since min_client_version can be raised while the app is running.
///
///   below min_client_version -> refuse writes, say to upgrade
///   schema differs           -> warn, keep working
///   otherwise                -> normal operation
/// </summary>
public sealed class TroutState
{
    private static readonly TimeSpan FreshFor = TimeSpan.FromMinutes(5);
    private static readonly TimeSpan RetryAfter = TimeSpan.FromSeconds(15);

    private readonly TroutRepository _repo;
    private readonly IOptionsMonitor<TroutOptions> _options;
    private readonly ILogger<TroutState> _logger;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private TroutSnapshot? _current;

    public TroutState(TroutRepository repo, IOptionsMonitor<TroutOptions> options, ILogger<TroutState> logger)
    {
        _repo = repo;
        _options = options;
        _logger = logger;
    }

    public TroutSnapshot? Current => _current;

    public async Task<TroutSnapshot> GetAsync(CancellationToken ct = default)
    {
        var snap = _current;
        if (snap is not null && DateTime.UtcNow - snap.CheckedAt < (snap.Ready ? FreshFor : RetryAfter)) return snap;
        return await RefreshAsync(ct);
    }

    public async Task<TroutSnapshot> RefreshAsync(CancellationToken ct = default)
    {
        await _gate.WaitAsync(ct);
        try
        {
            var snap = await ReadAsync(ct);
            if (snap.Problem is not null && snap.Problem != _current?.Problem) _logger.LogWarning("trout: {Problem}", snap.Problem);
            else if (snap.SkewMessage is not null && snap.SkewMessage != _current?.SkewMessage) _logger.LogWarning("trout: {Skew}", snap.SkewMessage);
            _current = snap;
            return snap;
        }
        finally
        {
            _gate.Release();
        }
    }

    private async Task<TroutSnapshot> ReadAsync(CancellationToken ct)
    {
        var now = DateTime.UtcNow;
        TroutSnapshot Problem(string p) => new(null, null, p, "refuse", false, null, now);

        var slug = _options.CurrentValue.AppSlug;
        if (string.IsNullOrWhiteSpace(slug)) return Problem("Trout:AppSlug is not set. Run /trout:init in this repository.");

        TroutMeta? meta;
        TroutApp? app;
        try
        {
            meta = await _repo.ReadMetaAsync(ct);
            if (meta is null) return Problem("The trout database has no schema. Run /trout:init.");
            app = await _repo.FindAppAsync(slug, ct);
        }
        catch (TroutConfigurationException e)
        {
            return Problem(e.Message);
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            _logger.LogWarning(e, "trout: could not read the trout database");
            return Problem($"Trout could not reach its database: {e.Message}");
        }
        if (app is null) return Problem($"App \"{slug}\" is not registered in the trout database. Run /trout:init.");

        if (TroutVersion.Compare(TroutVersion.Plugin, meta.MinClientVersion) < 0)
        {
            return new(meta, app, null, "refuse", false,
                $"This scaffold is trout {TroutVersion.Plugin}; the database requires at least {meta.MinClientVersion}. "
                + "Writes are refused until the scaffold is upgraded with /trout:upgrade.", now);
        }
        if (TroutVersion.Schema < meta.SchemaVersion)
        {
            return new(meta, app, null, "warn", true,
                $"The database is at schema {meta.SchemaVersion}; this scaffold was generated against {TroutVersion.Schema}. "
                + "Still safe to use - upgrade when convenient.", now);
        }
        if (TroutVersion.Schema > meta.SchemaVersion)
        {
            return new(meta, app, null, "warn", true,
                $"This scaffold expects schema {TroutVersion.Schema}; the database is at {meta.SchemaVersion}. "
                + "Run /trout:migrate to bring the database up.", now);
        }
        return new(meta, app, null, "ok", true, null, now);
    }
}

/// <summary>
/// Remembers what the signed-in users' tokens looked like, so /trout:status can
/// say whether the approver role claim is actually arriving. Held in memory and
/// flushed once a minute by <see cref="TroutBackgroundService"/>, so a request
/// never waits on it.
/// </summary>
public sealed class TroutAuthObserver
{
    private readonly object _lock = new();
    private DateTime? _principal, _roleClaim, _approver;

    public void Observe(ClaimsPrincipal user, TroutOptions options)
    {
        var now = DateTime.UtcNow;
        var carries = ClaimsTroutUserResolver.CarriesRoleClaim(user, options);
        var approver = ClaimsTroutUserResolver.HasApproverRole(user, options);
        lock (_lock)
        {
            _principal = now;
            if (carries) _roleClaim = now;
            if (approver) _approver = now;
        }
    }

    public (DateTime? Principal, DateTime? RoleClaim, DateTime? Approver)? Take()
    {
        lock (_lock)
        {
            if (_principal is null) return null;
            var taken = (_principal, _roleClaim, _approver);
            _principal = _roleClaim = _approver = null;
            return taken;
        }
    }

    /// <summary>Put back what a failed flush took, keeping anything newer.</summary>
    public void Restore((DateTime? Principal, DateTime? RoleClaim, DateTime? Approver) taken)
    {
        lock (_lock)
        {
            _principal ??= taken.Principal;
            _roleClaim ??= taken.RoleClaim;
            _approver ??= taken.Approver;
        }
    }
}

/// <summary>The resolved person behind a request, and their trout_principals row if it could be written.</summary>
public sealed record TroutViewer(TroutPrincipal Principal, string? PrincipalId);

/// <summary>
/// Resolves the signed-in user and upserts them into trout_principals, so the
/// agent can assign people who have used the board. Upserts are remembered for
/// ten minutes per person, and repeated when their name or email changes.
/// </summary>
public sealed class TroutPrincipals
{
    private readonly ITroutUserResolver _resolver;
    private readonly TroutRepository _repo;
    private readonly TroutAuthObserver _observer;
    private readonly IMemoryCache _cache;
    private readonly IOptionsMonitor<TroutOptions> _options;
    private readonly ILogger<TroutPrincipals> _logger;

    public TroutPrincipals(
        ITroutUserResolver resolver, TroutRepository repo, TroutAuthObserver observer,
        IMemoryCache cache, IOptionsMonitor<TroutOptions> options, ILogger<TroutPrincipals> logger)
    {
        _resolver = resolver;
        _repo = repo;
        _observer = observer;
        _cache = cache;
        _options = options;
        _logger = logger;
    }

    public async Task<TroutViewer?> CurrentAsync(HttpContext http, TroutSnapshot snap)
    {
        if (http.Items.TryGetValue(typeof(TroutViewer), out var memo)) return memo as TroutViewer;

        var principal = _resolver.Resolve(http.User);
        if (http.User.Identity?.IsAuthenticated == true) _observer.Observe(http.User, _options.CurrentValue);
        if (principal is null)
        {
            http.Items[typeof(TroutViewer)] = null;
            return null;
        }

        string? principalId = null;
        if (snap.Ready && snap.Writable)
        {
            var key = $"trout:principal:{snap.App!.AppId}:{principal.AuthScheme}:{principal.ExternalId}";
            if (_cache.TryGetValue(key, out (string Name, string? Email, string Id) seen)
                && seen.Name == principal.DisplayName && seen.Email == principal.Email)
            {
                principalId = seen.Id;
            }
            else
            {
                try
                {
                    principalId = await _repo.UpsertPrincipalAsync(snap.App.AppId, principal, http.RequestAborted);
                    _cache.Set(key, (principal.DisplayName, principal.Email, principalId), TimeSpan.FromMinutes(10));
                }
                catch (Exception e) when (e is not OperationCanceledException)
                {
                    // Reading the board must not depend on this write succeeding.
                    _logger.LogWarning(e, "trout: could not record principal {ExternalId}", principal.ExternalId);
                }
            }
        }

        var viewer = new TroutViewer(principal, principalId);
        http.Items[typeof(TroutViewer)] = viewer;
        return viewer;
    }
}

/// <summary>
/// Startup and periodic work: the fleet heartbeat (plugin_version and
/// last_seen_at in trout_app_clients, keyed by Trout:DeploymentLabel), the
/// skew re-check, and flushing auth observations. Never lets trout's database
/// being unreachable stop the host app from starting.
/// </summary>
public sealed class TroutBackgroundService : BackgroundService
{
    private static readonly TimeSpan Tick = TimeSpan.FromMinutes(1);
    private static readonly TimeSpan HeartbeatEvery = TimeSpan.FromMinutes(15);

    private readonly TroutState _state;
    private readonly TroutRepository _repo;
    private readonly TroutAuthObserver _observer;
    private readonly IOptionsMonitor<TroutOptions> _options;
    private readonly ILogger<TroutBackgroundService> _logger;

    public TroutBackgroundService(
        TroutState state, TroutRepository repo, TroutAuthObserver observer,
        IOptionsMonitor<TroutOptions> options, ILogger<TroutBackgroundService> logger)
    {
        _state = state;
        _repo = repo;
        _observer = observer;
        _options = options;
        _logger = logger;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        await Task.Yield(); // off the startup path
        var nextBeat = DateTime.MinValue;
        var warnedNoLabel = false;

        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                var label = _options.CurrentValue.DeploymentLabel;
                if (string.IsNullOrWhiteSpace(label))
                {
                    if (!warnedNoLabel)
                    {
                        _logger.LogWarning("trout: Trout:DeploymentLabel is not set, so this deployment will not appear in /trout:status.");
                        warnedNoLabel = true;
                    }
                }

                var beatDue = DateTime.UtcNow >= nextBeat;
                var snap = beatDue ? await _state.RefreshAsync(stoppingToken) : await _state.GetAsync(stoppingToken);
                var labelled = snap.App is not null && !string.IsNullOrWhiteSpace(label);
                if (beatDue)
                {
                    // Written regardless of skew: it is how /trout:status finds the deployments that are behind.
                    if (labelled) await _repo.HeartbeatAsync(snap.App!.AppId, label, snap.SchemaVersion, stoppingToken);
                    nextBeat = DateTime.UtcNow + (snap.Ready ? HeartbeatEvery : Tick);
                }
                if (labelled)
                {
                    if (snap.SchemaVersion >= 3 && _observer.Take() is { } seen)
                    {
                        try
                        {
                            await _repo.RecordAuthObservationAsync(snap.App!.AppId, label, seen.Principal, seen.RoleClaim, seen.Approver, stoppingToken);
                        }
                        catch
                        {
                            _observer.Restore(seen);
                            throw;
                        }
                    }
                }
            }
            catch (Exception e) when (e is not OperationCanceledException)
            {
                _logger.LogWarning(e, "trout: background check failed; retrying in a minute");
                nextBeat = DateTime.MinValue;
            }

            try
            {
                await Task.Delay(Tick, stoppingToken);
            }
            catch (OperationCanceledException)
            {
                return;
            }
        }
    }
}

/// <summary>Approve, request changes, reopen. Satisfied when the resolver says the person is privileged.</summary>
public sealed class TroutPrivilegedRequirement : IAuthorizationRequirement
{
}

public sealed class TroutPrivilegedHandler : AuthorizationHandler<TroutPrivilegedRequirement>
{
    private readonly ITroutUserResolver _resolver;

    public TroutPrivilegedHandler(ITroutUserResolver resolver)
    {
        _resolver = resolver;
    }

    protected override Task HandleRequirementAsync(AuthorizationHandlerContext context, TroutPrivilegedRequirement requirement)
    {
        if (_resolver.Resolve(context.User)?.IsPrivileged == true) context.Succeed(requirement);
        return Task.CompletedTask;
    }
}
