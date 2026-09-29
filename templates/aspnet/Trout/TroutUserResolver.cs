using System;
using System.Linq;
using System.Security.Claims;
using Microsoft.Extensions.Options;

namespace Trout.AspNetCore;

/// <summary>
/// Who is signed in, in trout's terms. The seam exists for three things that stay
/// app-specific: the stable identity claim, what makes someone privileged, and
/// (through board visibility policies) who sees which board. The app's
/// implementation lives in Trout/App/AppTroutUserResolver.cs, which is written
/// once and never regenerated.
/// </summary>
public interface ITroutUserResolver
{
    /// <summary>The person behind this request, or null if trout cannot tell who they are.</summary>
    TroutPrincipal? Resolve(ClaimsPrincipal user);
}

/// <summary>
/// Upserted into trout_principals on (app_id, auth_scheme, external_id), with the
/// display name snapshotted, so a rename does not fork the row.
/// </summary>
public sealed record TroutPrincipal(
    string AuthScheme, string ExternalId,
    string DisplayName, string? Email, bool IsPrivileged);

/// <summary>
/// The config-driven default, which covers plain Entra with no code. Claim names
/// come from Trout:Claims, each backed by the usual alternatives so mapped and
/// unmapped claim names both work.
///
/// Privileged means the Trout:ApproverRole app role is in the token, or, when it
/// is not, the person's external id or email is on Trout:ApproverAllowlist. A
/// plugin cannot create the app role - that is a tenant change - so the allowlist
/// keeps the board usable the day it is installed.
/// </summary>
public class ClaimsTroutUserResolver : ITroutUserResolver
{
    public const string ObjectIdUri = "http://schemas.microsoft.com/identity/claims/objectidentifier";

    private readonly IOptionsMonitor<TroutOptions> _options;

    public ClaimsTroutUserResolver(IOptionsMonitor<TroutOptions> options)
    {
        _options = options;
    }

    protected TroutOptions Options => _options.CurrentValue;

    public virtual TroutPrincipal? Resolve(ClaimsPrincipal user)
    {
        if (user.Identity?.IsAuthenticated != true) return null;
        var claims = Options.Claims;

        // oid, never sub: sub is pairwise per app registration, so it would not
        // reconcile one person across the apps sharing this database.
        var externalId = First(user, claims.ExternalId, "oid", ObjectIdUri);
        if (string.IsNullOrWhiteSpace(externalId)) return null;

        var email = First(user, claims.Email, "preferred_username", "email", ClaimTypes.Email, ClaimTypes.Upn);
        var displayName = First(user, claims.DisplayName, "name", ClaimTypes.Name)
            ?? user.Identity?.Name ?? email ?? externalId;

        return new TroutPrincipal(
            Options.AuthScheme, externalId, displayName, email,
            HasApproverRole(user, Options) || IsAllowlisted(externalId, email, Options));
    }

    /// <summary>The claim types that may carry the approver role, most specific first.</summary>
    public static string[] RoleClaimTypes(TroutOptions options) =>
        new[] { options.Claims.Role, "roles", ClaimTypes.Role }
            .Where(t => !string.IsNullOrWhiteSpace(t)).Distinct().ToArray();

    /// <summary>Whether the token carries the role claim at all - reported by /trout:status.</summary>
    public static bool CarriesRoleClaim(ClaimsPrincipal user, TroutOptions options) =>
        RoleClaimTypes(options).Any(t => user.HasClaim(c => c.Type == t));

    public static bool HasApproverRole(ClaimsPrincipal user, TroutOptions options)
    {
        var role = options.ApproverRole;
        if (string.IsNullOrWhiteSpace(role)) return false;
        return RoleClaimTypes(options).Any(t =>
            user.HasClaim(c => c.Type == t && string.Equals(c.Value, role, StringComparison.OrdinalIgnoreCase)));
    }

    public static bool IsAllowlisted(string externalId, string? email, TroutOptions options) =>
        options.ApproverAllowlist.Any(entry =>
            string.Equals(entry?.Trim(), externalId, StringComparison.OrdinalIgnoreCase)
            || (email is not null && string.Equals(entry?.Trim(), email, StringComparison.OrdinalIgnoreCase)));

    protected static string? First(ClaimsPrincipal user, params string?[] types)
    {
        foreach (var type in types)
        {
            if (string.IsNullOrWhiteSpace(type)) continue;
            var value = user.FindFirst(type)?.Value;
            if (!string.IsNullOrWhiteSpace(value)) return value.Trim();
        }
        return null;
    }
}
