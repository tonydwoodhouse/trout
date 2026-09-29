using System.Security.Claims;
using Microsoft.Extensions.Options;

namespace Trout.AspNetCore;

/// <summary>
/// This app's resolver. It starts as the config-driven Entra default, which needs
/// no code: Trout:Claims says which claims carry the id, name and email, and
/// Trout:ApproverRole / Trout:ApproverAllowlist say who is privileged.
///
/// Override Resolve when this app's users are not plain Entra - a legacy scheme
/// with its own identity claim, or privilege that comes from an app-specific
/// permission claim rather than an app role. Keep AuthScheme distinct per scheme
/// ("entra", "legacy") so the same person signing in two ways does not collide in
/// trout_principals, and keep ExternalId stable: never a display name, and never
/// anything that changes when someone is renamed.
///
/// A scheme that does not produce an authenticated ClaimsPrincipal at all (a
/// session-only login, say) also needs Trout:AuthorizationPolicy pointed at a
/// policy of the app's own that admits it; the default policy requires an
/// authenticated user.
/// </summary>
public sealed class AppTroutUserResolver : ClaimsTroutUserResolver
{
    public AppTroutUserResolver(IOptionsMonitor<TroutOptions> options) : base(options)
    {
    }

    public override TroutPrincipal? Resolve(ClaimsPrincipal user) => base.Resolve(user);
}
