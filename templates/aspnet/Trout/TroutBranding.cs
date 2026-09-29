using System;
using System.Globalization;
using System.Linq;

namespace Trout.AspNetCore;

/// <summary>
/// Config-driven branding, resolved once per request from Trout:Branding.
///
/// Every field is optional: with none set the board still looks like Trout rather
/// than an unstyled page. Nothing here trusts the configured values. The accent is
/// re-emitted as a hex colour this code computed itself, never as the string from
/// config, because it is inlined into a &lt;style&gt; block where an arbitrary
/// string would be script; and the two URLs are refused unless they are a path
/// inside the host app or an http(s) URL, because a javascript: href still runs
/// when a Razor-encoded attribute is clicked.
/// </summary>
public sealed record TroutBranding(string? LogoUrl, string? LogoUrlDark, string? BackText, string? BackHref, string? Css)
{
    public static readonly TroutBranding None = new(null, null, null, null, null);

    public bool HasBackLink => BackHref is not null;

    /// <summary>True when the two themes want different logo files, so both are rendered and CSS picks.</summary>
    public bool HasThemedLogos => LogoUrlDark is not null;

    public static TroutBranding From(TroutOptions options)
    {
        var b = options.Branding;
        if (b is null) return None;

        var href = SafeUrl(b.BackLink?.Href);
        var logo = SafeUrl(b.LogoUrl);
        var dark = SafeUrl(b.LogoUrlDark);
        return new TroutBranding(
            logo ?? dark,
            // Only a pair is worth rendering twice; one logo is used in both themes.
            logo is null || dark is null || logo == dark ? null : dark,
            href is null ? null : Trim(b.BackLink?.Text) ?? "Back",
            href,
            TroutPalette.Css(b.AccentColor));
    }

    private static string? Trim(string? s) => string.IsNullOrWhiteSpace(s) ? null : s.Trim();

    /// <summary>A path under the host app, or an absolute http(s) URL. Anything else is dropped.</summary>
    internal static string? SafeUrl(string? raw)
    {
        var value = Trim(raw);
        if (value is null) return null;
        if (value.Any(c => char.IsControl(c) || c is '"' or '\'' or '<' or '>')) return null;
        // "//host/path" is protocol-relative, not a path under this app.
        if (value.StartsWith('/') && !value.StartsWith("//", StringComparison.Ordinal)) return value;
        return Uri.TryCreate(value, UriKind.Absolute, out var uri)
            && (uri.Scheme == Uri.UriSchemeHttps || uri.Scheme == Uri.UriSchemeHttp)
                ? value
                : null;
    }
}

/// <summary>
/// The palette derived from one accent colour.
///
/// A brand colour is chosen to look right on the app's own pages, not to be
/// readable as link text on the board's two backgrounds - and the board has to
/// work in light and dark. So the configured colour is nudged towards or away from
/// each theme's background until it clears WCAG AA for body text (4.5:1), and the
/// result is what the board actually uses. A colour already clear of it is left
/// exactly as it was set.
/// </summary>
internal static class TroutPalette
{
    private const double AaText = 4.5;

    /// <summary>The lighter of the two light-theme backgrounds a link sits on, so the harder one.</summary>
    private const string LightBackground = "#ffffff";

    /// <summary>The lighter of the two dark-theme backgrounds, likewise.</summary>
    private const string DarkBackground = "#1b1e24";

    /// <summary>
    /// The custom properties overriding the stylesheet's defaults, or null when
    /// nothing is configured or the value is not a colour this understands.
    /// </summary>
    public static string? Css(string? accent)
    {
        if (!TryParse(accent, out var rgb)) return null;

        var light = Fit(rgb, Parse(LightBackground));
        var dark = Fit(rgb, Parse(DarkBackground));

        // The colour the accent is legible against when it is a button's fill
        // rather than its text: whichever of the two label colours contrasts more.
        // Measured on the colours actually emitted, not on pure black and white,
        // or the winner can be the one that reads worse.
        var onLight = Label(light);
        var onDark = Label(dark);

        return $$"""
:root { --t-accent: {{Hex(light)}}; --t-on-accent: {{onLight}}; }
@media (prefers-color-scheme: dark) {
  :root { --t-accent: {{Hex(dark)}}; --t-on-accent: {{onDark}}; }
}
""";
    }

    private const string LabelLight = "#ffffff";
    private const string LabelDark = "#111111";

    /// <summary>The text colour for a button filled with this accent.</summary>
    private static string Label((double R, double G, double B) accent) =>
        Contrast(accent, Parse(LabelLight)) >= Contrast(accent, Parse(LabelDark)) ? LabelLight : LabelDark;

    /// <summary>
    /// The nearest colour to <paramref name="colour"/>, along the line away from
    /// <paramref name="background"/>, that clears 4.5:1 against it. Steps of 2%
    /// rather than a solve: the arithmetic stays obvious, and the answer is stable.
    /// </summary>
    private static (double R, double G, double B) Fit((double R, double G, double B) colour, (double R, double G, double B) background)
    {
        if (Contrast(colour, background) >= AaText) return colour;

        // Away from the background: darken on a light one, lighten on a dark one.
        var towards = Luminance(background) > 0.35 ? (0.0, 0.0, 0.0) : (255.0, 255.0, 255.0);
        var best = colour;
        for (var step = 1; step <= 50; step++)
        {
            var mixed = Mix(colour, towards, step * 0.02);
            best = mixed;
            if (Contrast(mixed, background) >= AaText) break;
        }
        return best;
    }

    private static (double R, double G, double B) Mix((double R, double G, double B) a, (double R, double G, double B) b, double t) =>
        (a.R + ((b.R - a.R) * t), a.G + ((b.G - a.G) * t), a.B + ((b.B - a.B) * t));

    // ------------------------------------------------------------- colour maths --

    internal static bool TryParse(string? value, out (double R, double G, double B) rgb)
    {
        rgb = default;
        var s = value?.Trim();
        if (string.IsNullOrEmpty(s) || s[0] != '#') return false;
        s = s[1..];
        if (s.Length == 3) s = new string(new[] { s[0], s[0], s[1], s[1], s[2], s[2] });
        if (s.Length != 6 || !s.All(Uri.IsHexDigit)) return false;

        static double Byte(string hex) => int.Parse(hex, NumberStyles.HexNumber, CultureInfo.InvariantCulture);
        rgb = (Byte(s[..2]), Byte(s.Substring(2, 2)), Byte(s.Substring(4, 2)));
        return true;
    }

    private static (double R, double G, double B) Parse(string hex) =>
        TryParse(hex, out var rgb) ? rgb : (0, 0, 0);

    private static string Hex((double R, double G, double B) c)
    {
        static int Clamp(double v) => (int)Math.Round(Math.Clamp(v, 0, 255), MidpointRounding.AwayFromZero);
        return $"#{Clamp(c.R):x2}{Clamp(c.G):x2}{Clamp(c.B):x2}";
    }

    /// <summary>Relative luminance, WCAG 2.1 definition.</summary>
    private static double Luminance((double R, double G, double B) c)
    {
        static double Channel(double v)
        {
            var s = Math.Clamp(v, 0, 255) / 255.0;
            return s <= 0.04045 ? s / 12.92 : Math.Pow((s + 0.055) / 1.055, 2.4);
        }
        return (0.2126 * Channel(c.R)) + (0.7152 * Channel(c.G)) + (0.0722 * Channel(c.B));
    }

    internal static double Contrast((double R, double G, double B) a, (double R, double G, double B) b)
    {
        var la = Luminance(a);
        var lb = Luminance(b);
        return (Math.Max(la, lb) + 0.05) / (Math.Min(la, lb) + 0.05);
    }
}
