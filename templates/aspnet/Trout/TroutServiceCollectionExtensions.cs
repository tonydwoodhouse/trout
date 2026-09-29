using Microsoft.AspNetCore.Authorization;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Options;
using Trout.AspNetCore;

// In the framework's namespace so Program.cs needs no using for it.
namespace Microsoft.Extensions.DependencyInjection;

public static class TroutServiceCollectionExtensions
{
    /// <summary>
    /// Register trout: options from the "Trout" section, the repository, the
    /// resolver seam (Trout/App/AppTroutUserResolver.cs), and the two policies.
    ///
    /// The policies are added only if the host has not defined policies of those
    /// names itself, so an app can replace either by registering its own with
    /// AddAuthorization. The defaults: Trout:AuthorizationPolicy admits any
    /// authenticated user (the board sits behind the host's own sign-in);
    /// Trout:PrivilegedPolicy admits whoever the resolver says is privileged.
    /// </summary>
    public static IServiceCollection AddTrout(this IServiceCollection services, IConfiguration configuration)
    {
        services.AddOptions<TroutOptions>().Bind(configuration.GetSection(TroutOptions.SectionName));

        services.AddMemoryCache();
        services.AddHttpContextAccessor();
        // The board is a cookie-authenticated page that takes form posts, so every
        // one of them carries a token. Validated in the endpoints rather than by
        // UseAntiforgery, so mounting the board stays one line in Program.cs.
        services.AddAntiforgery();
        // Server-rendered Razor components for the board and task pages. Static
        // rendering only: no circuit, no WebSocket, no node build step.
        services.AddRazorComponents();

        services.AddSingleton<TroutRepository>();
        services.AddSingleton<TroutState>();
        services.AddSingleton<TroutAuthObserver>();
        services.AddScoped<ITroutUserResolver, AppTroutUserResolver>();
        services.AddScoped<TroutPrincipals>();
        services.AddScoped<IAuthorizationHandler, TroutPrivilegedHandler>();
        services.AddHostedService<TroutBackgroundService>();

        services.AddAuthorization();
        services.AddOptions<AuthorizationOptions>().PostConfigure<IOptions<TroutOptions>>((auth, trout) =>
        {
            var o = trout.Value;
            if (auth.GetPolicy(o.AuthorizationPolicy) is null)
            {
                auth.AddPolicy(o.AuthorizationPolicy, p => p.RequireAuthenticatedUser());
            }
            if (auth.GetPolicy(o.PrivilegedPolicy) is null)
            {
                auth.AddPolicy(o.PrivilegedPolicy, p => p.RequireAuthenticatedUser().AddRequirements(new TroutPrivilegedRequirement()));
            }
        });

        return services;
    }
}
