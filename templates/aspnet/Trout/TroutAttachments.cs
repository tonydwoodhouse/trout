using System;
using System.Collections.Generic;
using System.Linq;
using System.Text;

namespace Trout.AspNetCore;

/// <summary>
/// What may be attached, and how a file is handed back on the way out.
///
/// The bytes live in the database for now (no blob store is provisioned), so the
/// cap is a real one: a default 4 MB, configurable per app. Three rules keep an
/// upload from becoming the host app's problem:
///
///   * the declared content type is allowlisted, stored, and never trusted - a
///     download is served as the stored type only while that type is still one
///     this app accepts, and as application/octet-stream otherwise;
///   * every download carries Content-Disposition: attachment and nosniff, so
///     nothing a person uploads can render inside the host app's origin;
///   * the filename is reduced to its last segment and stripped of anything a
///     header or a file system would read as structure.
/// </summary>
public static class TroutAttachments
{
    public const int DefaultMaxBytes = 4 * 1024 * 1024;

    /// <summary>Enough slack for the multipart envelope: boundaries, the token field, the headers.</summary>
    public const int Envelope = 64 * 1024;

    public const string Octets = "application/octet-stream";

    /// <summary>
    /// The types accepted when Trout:Attachments:ContentTypes is empty. Deliberately
    /// short: it is what stakeholders attach to a task - a screenshot, a log, a
    /// spreadsheet, a document. An app that needs more sets its own list, where
    /// "image/*" and "*/*" both work.
    /// </summary>
    public static readonly IReadOnlyList<string> DefaultTypes = new[]
    {
        "image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp",
        "application/pdf",
        "text/plain", "text/csv", "text/markdown", "application/json", "text/xml",
        "application/zip", "application/x-zip-compressed",
        "application/msword",
        "application/vnd.ms-excel",
        "application/vnd.ms-powerpoint",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    };

    /// <summary>
    /// Types that are never served back as themselves, whatever the allowlist says.
    /// Content-Disposition and nosniff already stop them rendering; this is the belt
    /// to that pair of braces, because a mistake here is stored XSS on the host's
    /// own origin.
    /// </summary>
    private static readonly HashSet<string> NeverServeAsDeclared = new(StringComparer.OrdinalIgnoreCase)
    {
        "text/html", "application/xhtml+xml", "image/svg+xml", "application/xml",
        "text/javascript", "application/javascript", "application/x-javascript",
    };

    public static int MaxBytes(TroutOptions options)
    {
        var configured = options.Attachments.MaxBytes;
        return configured > 0 ? configured : DefaultMaxBytes;
    }

    public static IReadOnlyList<string> AllowedTypes(TroutOptions options)
    {
        var configured = options.Attachments.ContentTypes
            .Where(t => !string.IsNullOrWhiteSpace(t))
            .Select(t => t.Trim().ToLowerInvariant())
            .Distinct()
            .ToList();
        return configured.Count > 0 ? configured : DefaultTypes;
    }

    /// <summary>The media type alone: no charset, no boundary, lower case, never empty.</summary>
    public static string Normalise(string? contentType)
    {
        var value = (contentType ?? "").Split(';')[0].Trim().ToLowerInvariant();
        return value.Length == 0 || value.Length > 127 ? Octets : value;
    }

    /// <summary>Matches an exact entry, a "type/*" entry, or "*/*".</summary>
    public static bool IsAllowed(TroutOptions options, string? contentType)
    {
        var type = Normalise(contentType);
        var slash = type.IndexOf('/');
        var family = slash < 0 ? type : type[..slash] + "/*";
        return AllowedTypes(options).Any(a => a == type || a == family || a == "*/*");
    }

    /// <summary>
    /// The type a download is served as. The stored string is whatever the browser
    /// declared when the file was uploaded, possibly by an older build with a wider
    /// allowlist, so it is re-checked here rather than trusted from the row.
    /// </summary>
    public static string ServeAs(TroutOptions options, string? stored)
    {
        var type = Normalise(stored);
        return NeverServeAsDeclared.Contains(type) || !IsAllowed(options, type) ? Octets : type;
    }

    /// <summary>
    /// The last segment of whatever was posted, with anything a path, a header or a
    /// shell would read as structure taken out. Never empty, never longer than the
    /// column.
    /// </summary>
    public static string SafeFilename(string? filename)
    {
        // Everything a path, a header or a file system reads as structure. Verbatim,
        // so the list stays legible: a quote, a backslash, a slash and the rest.
        const string Structure = @"""'<>|*?\/:";

        var raw = filename ?? "";
        var cut = raw.LastIndexOfAny(new[] { '/', '\\', ':' });
        if (cut >= 0) raw = raw[(cut + 1)..];

        var clean = new StringBuilder(raw.Length);
        foreach (var c in raw)
        {
            if (char.IsControl(c) || Structure.Contains(c)) continue;
            clean.Append(c);
        }
        var name = clean.ToString().Trim().Trim('.').Trim();
        if (name.Length == 0) name = "attachment";
        return name.Length <= 200 ? name : name[..200];
    }

    /// <summary>
    /// Content-Disposition for a download: always an attachment, with an ASCII
    /// fallback and the real name as RFC 5987, so a filename with an accent in it
    /// survives without putting raw bytes into a header.
    /// </summary>
    public static string Disposition(string filename)
    {
        var name = SafeFilename(filename);
        var ascii = new StringBuilder(name.Length);
        foreach (var c in name) ascii.Append(c is >= ' ' and <= '~' ? c : '_');
        return $"attachment; filename=\"{ascii}\"; filename*=UTF-8''{Uri.EscapeDataString(name)}";
    }

    /// <summary>The file input's accept attribute, so the picker filters before anything is uploaded.</summary>
    public static string Accept(TroutOptions options) => string.Join(",", AllowedTypes(options));

    /// <summary>What the page says is accepted, in one line under the file input.</summary>
    public static string Describe(TroutOptions options)
    {
        var types = AllowedTypes(options);
        if (types.Any(t => t == "*/*")) return "Any kind of file.";
        if (UsesDefaults(options)) return "Images, PDFs, text, spreadsheets and documents.";
        return $"{types.Count} file types, set by this app.";
    }

    private static bool UsesDefaults(TroutOptions options) =>
        !options.Attachments.ContentTypes.Any(t => !string.IsNullOrWhiteSpace(t));
}
