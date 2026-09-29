using System;
using System.Collections.Generic;
using System.Linq;
using System.Security.Cryptography;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Data.SqlClient;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Options;

namespace Trout.AspNetCore;

/// <summary>
/// Every query the scaffolded runtime makes, in one place. Parameterised
/// throughout, never concatenated, and every one scoped by app_id here rather
/// than by trusting the caller - a request for another app's rows has no SQL to
/// reach.
///
/// SQL Server only, like the rest of v1. Queries are plain T-SQL so a Postgres
/// port is a second class, not a refactor.
///
/// The runtime login has SELECT, INSERT and UPDATE on trout_ tables and nothing
/// else: nothing here issues DDL or DELETE.
/// </summary>
public sealed class TroutRepository
{
    private readonly IConfiguration _configuration;
    private readonly IOptionsMonitor<TroutOptions> _options;

    public TroutRepository(IConfiguration configuration, IOptionsMonitor<TroutOptions> options)
    {
        _configuration = configuration;
        _options = options;
    }

    private async Task<SqlConnection> OpenAsync(CancellationToken ct)
    {
        var name = _options.CurrentValue.ConnectionStringName;
        var cs = _configuration.GetConnectionString(name);
        if (string.IsNullOrWhiteSpace(cs))
        {
            throw new TroutConfigurationException(
                $"There is no connection string named \"{name}\" (ConnectionStrings:{name}). "
                + "Set it the way this app sets its other secrets - user-secrets locally, "
                + "App Service settings or Key Vault when deployed.");
        }
        var conn = new SqlConnection(cs);
        await conn.OpenAsync(ct);
        return conn;
    }

    private static SqlCommand Command(SqlConnection conn, string sql, params (string Name, object? Value)[] args) =>
        Command(conn, null, sql, args);

    private static SqlCommand Command(SqlConnection conn, SqlTransaction? tx, string sql, params (string Name, object? Value)[] args)
    {
        var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = sql;
        foreach (var (name, value) in args)
        {
            var p = cmd.Parameters.AddWithValue(name, value ?? DBNull.Value);
            // AddWithValue picks the legacy datetime type, which rounds to 3.33ms.
            if (value is DateTime) p.SqlDbType = System.Data.SqlDbType.DateTime2;
        }
        return cmd;
    }

    /// <summary>A 12-character base32 id from a CSPRNG, the same alphabet as the plugin's lib/ids.mjs.</summary>
    public static string NewId()
    {
        const string alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
        Span<byte> bytes = stackalloc byte[12];
        RandomNumberGenerator.Fill(bytes);
        var chars = new char[12];
        for (var i = 0; i < 12; i++) chars[i] = alphabet[bytes[i] & 31];
        return new string(chars);
    }

    // ------------------------------------------------------------ schema state --

    /// <summary>trout_meta, or null when the database has no trout schema.</summary>
    public async Task<TroutMeta?> ReadMetaAsync(CancellationToken ct = default)
    {
        await using var conn = await OpenAsync(ct);
        await using var cmd = Command(conn,
            "IF OBJECT_ID('trout_meta', 'U') IS NULL SELECT CAST(NULL AS INT) AS schema_version, CAST(NULL AS NVARCHAR(20)) AS min_client_version "
            + "ELSE SELECT schema_version, min_client_version FROM trout_meta WHERE singleton = 'X'");
        await using var r = await cmd.ExecuteReaderAsync(ct);
        if (!await r.ReadAsync(ct) || r.IsDBNull(0)) return null;
        return new TroutMeta(r.GetInt32(0), r.GetString(1));
    }

    public async Task<TroutApp?> FindAppAsync(string slug, CancellationToken ct = default)
    {
        await using var conn = await OpenAsync(ct);
        await using var cmd = Command(conn,
            "SELECT app_id, slug, name FROM trout_apps WHERE slug = @slug", ("@slug", slug));
        await using var r = await cmd.ExecuteReaderAsync(ct);
        return await r.ReadAsync(ct) ? new TroutApp(r.GetString(0), r.GetString(1), r.GetString(2)) : null;
    }

    // ------------------------------------------------------------------- fleet --

    /// <summary>
    /// One row per deployment in trout_app_clients, keyed by app plus the explicit
    /// DeploymentLabel, so /trout:status can report staging and production
    /// independently. The auth columns arrive with schema 3.
    /// </summary>
    public async Task HeartbeatAsync(string appId, string deploymentLabel, int schemaVersion, CancellationToken ct = default)
    {
        var o = _options.CurrentValue;
        var auth = schemaVersion >= 3;
        var now = DateTime.UtcNow;
        var set = "plugin_version = @version, last_seen_at = @now"
            + (auth ? ", role_claim_type = @roleClaim, approver_role = @role, allowlist_count = @allow" : "");
        var args = new List<(string, object?)>
        {
            ("@appId", appId), ("@label", deploymentLabel), ("@version", TroutVersion.Plugin), ("@now", now),
        };
        if (auth)
        {
            args.Add(("@roleClaim", o.Claims.Role));
            args.Add(("@role", o.ApproverRole));
            args.Add(("@allow", o.ApproverAllowlist.Count(e => !string.IsNullOrWhiteSpace(e))));
        }

        await using var conn = await OpenAsync(ct);
        async Task<bool> Update()
        {
            await using var update = Command(conn,
                $"UPDATE trout_app_clients SET {set} "
                + "WHERE app_id = @appId AND deployment_label = @label AND client_kind = 'app'", args.ToArray());
            return await update.ExecuteNonQueryAsync(ct) > 0;
        }

        if (await Update()) return;
        try
        {
            await using var insert = Command(conn,
                "INSERT INTO trout_app_clients (client_id, app_id, deployment_label, plugin_version, client_kind, first_seen_at, last_seen_at) "
                + "VALUES (@clientId, @appId, @label, @version, 'app', @now, @now)",
                args.Take(4).Append(("@clientId", NewId())).ToArray());
            await insert.ExecuteNonQueryAsync(ct);
        }
        catch (SqlException e) when (IsDuplicate(e))
        {
            // Another instance of this deployment inserted first; update theirs.
        }
        // The insert carries only the original columns; the auth ones go through the update.
        if (auth) await Update();
    }

    /// <summary>What this deployment has seen of its users' tokens. Only moves timestamps forward.</summary>
    public async Task RecordAuthObservationAsync(
        string appId, string deploymentLabel,
        DateTime? principalSeen, DateTime? roleClaimSeen, DateTime? approverSeen, CancellationToken ct = default)
    {
        await using var conn = await OpenAsync(ct);
        await using var cmd = Command(conn,
            "UPDATE trout_app_clients SET "
            + "principal_seen_at = CASE WHEN @p IS NOT NULL AND (principal_seen_at IS NULL OR principal_seen_at < @p) THEN @p ELSE principal_seen_at END, "
            + "role_claim_seen_at = CASE WHEN @r IS NOT NULL AND (role_claim_seen_at IS NULL OR role_claim_seen_at < @r) THEN @r ELSE role_claim_seen_at END, "
            + "approver_seen_at = CASE WHEN @a IS NOT NULL AND (approver_seen_at IS NULL OR approver_seen_at < @a) THEN @a ELSE approver_seen_at END "
            + "WHERE app_id = @appId AND deployment_label = @label AND client_kind = 'app'",
            ("@appId", appId), ("@label", deploymentLabel),
            ("@p", principalSeen), ("@r", roleClaimSeen), ("@a", approverSeen));
        foreach (SqlParameter p in cmd.Parameters)
        {
            if (p.ParameterName is "@p" or "@r" or "@a") p.SqlDbType = System.Data.SqlDbType.DateTime2;
        }
        await cmd.ExecuteNonQueryAsync(ct);
    }

    // -------------------------------------------------------------- principals --

    /// <summary>
    /// Upsert on (app_id, auth_scheme, external_id), snapshotting the display name
    /// and email, so a rename refreshes the row rather than forking it.
    /// </summary>
    public async Task<string> UpsertPrincipalAsync(string appId, TroutPrincipal p, CancellationToken ct = default)
    {
        var now = DateTime.UtcNow;
        await using var conn = await OpenAsync(ct);
        for (var attempt = 0; ; attempt++)
        {
            await using var update = Command(conn,
                "UPDATE trout_principals SET display_name = @name, email = @email, updated_at = @now, last_seen_at = @now "
                + "OUTPUT inserted.principal_id "
                + "WHERE app_id = @appId AND auth_scheme = @scheme AND external_id = @ext",
                ("@appId", appId), ("@scheme", p.AuthScheme), ("@ext", p.ExternalId),
                ("@name", Truncate(p.DisplayName, 200)), ("@email", Truncate(p.Email, 320)), ("@now", now));
            if (await update.ExecuteScalarAsync(ct) is string existing) return existing;

            var id = NewId();
            try
            {
                await using var insert = Command(conn,
                    "INSERT INTO trout_principals (principal_id, app_id, auth_scheme, external_id, display_name, email, created_at, updated_at, last_seen_at) "
                    + "VALUES (@id, @appId, @scheme, @ext, @name, @email, @now, @now, @now)",
                    ("@id", id), ("@appId", appId), ("@scheme", p.AuthScheme), ("@ext", p.ExternalId),
                    ("@name", Truncate(p.DisplayName, 200)), ("@email", Truncate(p.Email, 320)), ("@now", now));
                await insert.ExecuteNonQueryAsync(ct);
                return id;
            }
            catch (SqlException e) when (IsDuplicate(e) && attempt == 0)
            {
                // Two first requests from the same person raced; the other one inserted.
            }
        }
    }

    // ------------------------------------------------------------------ boards --

    public async Task<TroutBoard?> FindBoardAsync(string appId, string slug, CancellationToken ct = default)
    {
        await using var conn = await OpenAsync(ct);
        await using var cmd = Command(conn,
            "SELECT board_id, slug, name, key_prefix, visibility_policy FROM trout_boards "
            + "WHERE app_id = @appId AND slug = @slug AND deleted_at IS NULL",
            ("@appId", appId), ("@slug", slug));
        await using var r = await cmd.ExecuteReaderAsync(ct);
        return await r.ReadAsync(ct)
            ? new TroutBoard(r.GetString(0), r.GetString(1), r.GetString(2), r.GetString(3), NullableString(r, 4))
            : null;
    }

    /// <summary>
    /// The cards for a board. Open work in full; done and cancelled only from the
    /// last ClosedDays, since those columns only grow. Counts are over everything,
    /// so the page can say how many older cards it is not showing.
    /// </summary>
    public async Task<TroutBoardContents> ListBoardTasksAsync(string appId, string boardId, int schemaVersion, CancellationToken ct = default)
    {
        var closedSince = DateTime.UtcNow.AddDays(-Math.Max(1, _options.CurrentValue.ClosedDays));
        await using var conn = await OpenAsync(ct);

        var cards = new List<TroutTaskCard>();
        await using (var cmd = Command(conn,
            "SELECT TOP (2000) t.task_id, t.task_key, t.title, t.status, t.priority, p.display_name, "
            + "t.due_at, t.updated_at, t.completed_at, t.sort_order "
            + "FROM trout_tasks t "
            + "LEFT JOIN trout_principals p ON p.principal_id = t.assignee_id AND p.app_id = t.app_id "
            + "WHERE t.app_id = @appId AND t.board_id = @boardId AND t.deleted_at IS NULL "
            + "AND (t.status NOT IN ('done', 'cancelled') OR COALESCE(t.completed_at, t.updated_at) >= @closedSince) "
            + "ORDER BY t.sort_order, t.task_key",
            ("@appId", appId), ("@boardId", boardId), ("@closedSince", closedSince)))
        await using (var r = await cmd.ExecuteReaderAsync(ct))
        {
            while (await r.ReadAsync(ct))
            {
                cards.Add(new TroutTaskCard
                {
                    TaskId = r.GetString(0),
                    TaskKey = r.GetString(1),
                    Title = r.GetString(2),
                    Status = r.GetString(3),
                    Priority = r.GetString(4),
                    AssigneeName = NullableString(r, 5),
                    DueAt = NullableUtc(r, 6),
                    UpdatedAt = Utc(r.GetDateTime(7)),
                    CompletedAt = NullableUtc(r, 8),
                    SortOrder = r.GetDouble(9),
                });
            }
        }

        var counts = new Dictionary<string, int>(StringComparer.Ordinal);
        await using (var cmd = Command(conn,
            "SELECT status, COUNT(*) FROM trout_tasks WHERE app_id = @appId AND board_id = @boardId AND deleted_at IS NULL GROUP BY status",
            ("@appId", appId), ("@boardId", boardId)))
        await using (var r = await cmd.ExecuteReaderAsync(ct))
        {
            while (await r.ReadAsync(ct)) counts[r.GetString(0)] = r.GetInt32(1);
        }

        // deleted_at on the join arrived with schema 2.
        var joinLive = schemaVersion >= 2 ? "AND tl.deleted_at IS NULL " : "";
        var labels = new Dictionary<string, List<TroutLabel>>(StringComparer.Ordinal);
        await using (var cmd = Command(conn,
            "SELECT tl.task_id, l.name, l.colour FROM trout_task_labels tl "
            + "JOIN trout_labels l ON l.label_id = tl.label_id AND l.app_id = tl.app_id "
            + "JOIN trout_tasks t ON t.task_id = tl.task_id AND t.app_id = tl.app_id "
            + "WHERE tl.app_id = @appId AND t.board_id = @boardId AND t.deleted_at IS NULL AND l.deleted_at IS NULL "
            + joinLive
            + "ORDER BY l.name",
            ("@appId", appId), ("@boardId", boardId)))
        await using (var r = await cmd.ExecuteReaderAsync(ct))
        {
            while (await r.ReadAsync(ct))
            {
                var id = r.GetString(0);
                if (!labels.TryGetValue(id, out var list)) labels[id] = list = new List<TroutLabel>();
                list.Add(new TroutLabel(r.GetString(1), NullableString(r, 2)));
            }
        }
        foreach (var c in cards) c.Labels = labels.TryGetValue(c.TaskId, out var l) ? l : new List<TroutLabel>();

        // The deployment badge, derived rather than stored (see DeploymentsAsync).
        // One query for the whole board, and none of it is written anywhere.
        var deployed = await DeploymentsAsync(conn, appId, boardId, ct);
        foreach (var c in cards) c.Deployment = deployed.GetValueOrDefault(c.TaskId);

        return new TroutBoardContents(cards, counts);
    }

    // ---------------------------------------------------------------- releases --
    // A release is a batch of tasks, not a task, and only the agent writes one: it
    // knows what shipped, so at deploy time it opens a release, links every task
    // whose key appears in the commits in range, and stamps environment rows as the
    // deploy progresses. The board only reads them.
    //
    // A task's deployment state is DERIVED and never stored: the furthest
    // environment reached by any release containing it, where "furthest" is
    // pipeline_rank, written onto the row by whoever knew the pipeline. That is why
    // the badge on a card cannot drift - there is nothing to keep in sync, and this
    // scaffold needs no list of environment names to render one.

    /// <summary>
    /// The badge for every card on a board, in one query: for each task, the
    /// highest-ranked environment any live release containing it has actually
    /// reached. Ties go to the most recent deploy, which is what keeps an app
    /// whose environments are all off the pipeline (every rank 0) sensible.
    /// </summary>
    private static async Task<Dictionary<string, TroutDeployment>> DeploymentsAsync(
        SqlConnection conn, string appId, string boardId, CancellationToken ct)
    {
        var out_ = new Dictionary<string, TroutDeployment>(StringComparer.Ordinal);
        await using var cmd = Command(conn,
            "SELECT x.task_id, x.environment, x.deployed_at, x.label FROM ("
            + "  SELECT rt.task_id, e.environment, e.deployed_at, r.label, ROW_NUMBER() OVER ("
            + "    PARTITION BY rt.task_id ORDER BY e.pipeline_rank DESC, e.deployed_at DESC, e.environment) AS rn"
            + "  FROM trout_release_tasks rt"
            + "  JOIN trout_releases r ON r.release_id = rt.release_id AND r.app_id = rt.app_id"
            + "  JOIN trout_release_environments e ON e.release_id = rt.release_id AND e.app_id = rt.app_id"
            + "  JOIN trout_tasks t ON t.task_id = rt.task_id AND t.app_id = rt.app_id"
            + "  WHERE rt.app_id = @appId AND t.board_id = @boardId AND t.deleted_at IS NULL"
            + "    AND r.deleted_at IS NULL AND e.status = @deployed"
            + ") x WHERE x.rn = 1",
            ("@appId", appId), ("@boardId", boardId), ("@deployed", TroutEnvironments.Deployed));
        await using var r = await cmd.ExecuteReaderAsync(ct);
        while (await r.ReadAsync(ct))
        {
            out_[r.GetString(0)] = new TroutDeployment(r.GetString(1), NullableUtc(r, 2), r.GetString(3));
        }
        return out_;
    }

    /// <summary>
    /// Every release one task is in, with where each has got to. The task page
    /// shows these under the badge, so "production, 12 Sep" can be traced back to
    /// the release that took it there.
    /// </summary>
    private static async Task<List<TroutRelease>> ReleasesForTaskAsync(
        SqlConnection conn, string appId, string taskId, CancellationToken ct)
    {
        var releases = new List<TroutRelease>();
        await using var cmd = Command(conn,
            "SELECT r.release_id, r.label, r.created_at, e.environment, e.status, e.pipeline_rank, e.deployed_at "
            + "FROM trout_release_tasks rt "
            + "JOIN trout_releases r ON r.release_id = rt.release_id AND r.app_id = rt.app_id "
            + "LEFT JOIN trout_release_environments e ON e.release_id = rt.release_id AND e.app_id = rt.app_id "
            + "WHERE rt.app_id = @appId AND rt.task_id = @taskId AND r.deleted_at IS NULL "
            + "ORDER BY r.created_at DESC, r.release_id, e.pipeline_rank, e.environment",
            ("@appId", appId), ("@taskId", taskId));
        await using var r = await cmd.ExecuteReaderAsync(ct);
        while (await r.ReadAsync(ct))
        {
            var id = r.GetString(0);
            var release = releases.FirstOrDefault(x => x.ReleaseId == id);
            if (release is null)
            {
                release = new TroutRelease(id, r.GetString(1), Utc(r.GetDateTime(2)));
                releases.Add(release);
            }
            if (r.IsDBNull(3)) continue;   // opened, but not yet on its way anywhere
            release.Environments.Add(new TroutReleaseEnvironment(
                r.GetString(3), r.GetString(4), r.GetInt32(5), NullableUtc(r, 6)));
        }
        return releases;
    }

    // ------------------------------------------------------------------- tasks --

    /// <summary>A task with its comments, history, labels, links and attachment metadata - never the bytes.</summary>
    public async Task<TroutTaskDetail?> GetTaskAsync(string appId, string boardId, string taskKey, int schemaVersion, CancellationToken ct = default)
    {
        await using var conn = await OpenAsync(ct);
        TroutTaskDetail task;
        string? assigneeId, reporterId;

        await using (var cmd = Command(conn,
            "SELECT t.task_id, t.task_key, t.title, t.description, t.status, t.priority, t.assignee_id, t.reporter_id, "
            + "t.due_at, t.started_at, t.completed_at, t.created_at, t.updated_at, t.sort_order "
            + "FROM trout_tasks t WHERE t.app_id = @appId AND t.board_id = @boardId AND t.task_key = @key AND t.deleted_at IS NULL",
            ("@appId", appId), ("@boardId", boardId), ("@key", taskKey)))
        await using (var r = await cmd.ExecuteReaderAsync(ct))
        {
            if (!await r.ReadAsync(ct)) return null;
            task = new TroutTaskDetail
            {
                TaskId = r.GetString(0),
                TaskKey = r.GetString(1),
                Title = r.GetString(2),
                Description = NullableString(r, 3),
                Status = r.GetString(4),
                Priority = r.GetString(5),
                DueAt = NullableUtc(r, 8),
                StartedAt = NullableUtc(r, 9),
                CompletedAt = NullableUtc(r, 10),
                CreatedAt = Utc(r.GetDateTime(11)),
                UpdatedAt = Utc(r.GetDateTime(12)),
                SortOrder = r.GetDouble(13),
            };
            assigneeId = NullableString(r, 6);
            reporterId = NullableString(r, 7);
        }
        var taskArgs = new (string, object?)[] { ("@appId", appId), ("@taskId", task.TaskId) };

        var joinLive = schemaVersion >= 2 ? "AND tl.deleted_at IS NULL " : "";
        await using (var cmd = Command(conn,
            "SELECT l.name, l.colour FROM trout_task_labels tl JOIN trout_labels l ON l.label_id = tl.label_id AND l.app_id = tl.app_id "
            + "WHERE tl.app_id = @appId AND tl.task_id = @taskId AND l.deleted_at IS NULL " + joinLive + "ORDER BY l.name",
            taskArgs))
        await using (var r = await cmd.ExecuteReaderAsync(ct))
        {
            while (await r.ReadAsync(ct)) task.Labels.Add(new TroutLabel(r.GetString(0), NullableString(r, 1)));
        }

        await using (var cmd = Command(conn,
            "SELECT c.comment_id, c.parent_comment_id, c.actor_type, p.display_name, c.body, c.created_at "
            + "FROM trout_comments c LEFT JOIN trout_principals p ON p.principal_id = c.author_principal_id AND p.app_id = c.app_id "
            + "WHERE c.app_id = @appId AND c.task_id = @taskId AND c.deleted_at IS NULL ORDER BY c.created_at, c.comment_id",
            taskArgs))
        await using (var r = await cmd.ExecuteReaderAsync(ct))
        {
            while (await r.ReadAsync(ct))
            {
                task.Comments.Add(new TroutComment(r.GetString(0), NullableString(r, 1), r.GetString(2),
                    NullableString(r, 3), r.GetString(4), Utc(r.GetDateTime(5))));
            }
        }

        await using (var cmd = Command(conn,
            "SELECT e.actor_type, p.display_name, e.field, e.old_value, e.new_value, e.occurred_at "
            + "FROM trout_task_events e LEFT JOIN trout_principals p ON p.principal_id = e.actor_principal_id AND p.app_id = e.app_id "
            + "WHERE e.app_id = @appId AND e.task_id = @taskId ORDER BY e.occurred_at, e.event_id",
            taskArgs))
        await using (var r = await cmd.ExecuteReaderAsync(ct))
        {
            while (await r.ReadAsync(ct))
            {
                task.Events.Add(new TroutEvent(r.GetString(0), NullableString(r, 1), r.GetString(2),
                    NullableString(r, 3), NullableString(r, 4), Utc(r.GetDateTime(5))));
            }
        }

        await using (var cmd = Command(conn,
            "SELECT a.attachment_id, a.filename, a.content_type, a.size_bytes, a.uploaded_at, p.display_name, a.uploaded_by "
            + "FROM trout_attachments a LEFT JOIN trout_principals p ON p.principal_id = a.uploaded_by AND p.app_id = a.app_id "
            + "WHERE a.app_id = @appId AND a.task_id = @taskId AND a.deleted_at IS NULL ORDER BY a.uploaded_at",
            taskArgs))
        await using (var r = await cmd.ExecuteReaderAsync(ct))
        {
            while (await r.ReadAsync(ct))
            {
                task.Attachments.Add(new TroutAttachmentInfo(r.GetString(0), r.GetString(1), r.GetString(2),
                    r.GetInt64(3), Utc(r.GetDateTime(4)), NullableString(r, 5), NullableString(r, 6)));
            }
        }

        // The task at the other end has to be one somebody can still open: a link
        // to a deleted task is a dangling key, not a relationship. The link row
        // itself is left alone - unlinking is the deliberate act, and deleting a
        // task is not it.
        var linkLive = schemaVersion >= 2 ? "AND l.deleted_at IS NULL " : "";
        await using (var cmd = Command(conn,
            "SELECT l.link_type, 'outgoing', r.task_key, r.title FROM trout_task_links l "
            + "JOIN trout_tasks r ON r.task_id = l.related_task_id AND r.app_id = l.app_id "
            + "WHERE l.app_id = @appId AND l.task_id = @taskId AND r.deleted_at IS NULL " + linkLive
            + "UNION ALL "
            + "SELECT l.link_type, 'incoming', r.task_key, r.title FROM trout_task_links l "
            + "JOIN trout_tasks r ON r.task_id = l.task_id AND r.app_id = l.app_id "
            + "WHERE l.app_id = @appId AND l.related_task_id = @taskId AND r.deleted_at IS NULL " + linkLive,
            taskArgs))
        await using (var r = await cmd.ExecuteReaderAsync(ct))
        {
            while (await r.ReadAsync(ct))
            {
                task.Links.Add(new TroutLink(r.GetString(0), r.GetString(1), r.GetString(2), r.GetString(3)));
            }
        }

        // The releases this task shipped in, and the badge derived from them: the
        // furthest environment any of them actually reached.
        task.Releases.AddRange(await ReleasesForTaskAsync(conn, appId, task.TaskId, ct));
        task.Deployment = task.Releases
            .SelectMany(rel => rel.Environments.Select(e => (Release: rel, Environment: e)))
            .Where(x => x.Environment.Status == TroutEnvironments.Deployed)
            .OrderByDescending(x => x.Environment.PipelineRank)
            .ThenByDescending(x => x.Environment.DeployedAt ?? DateTime.MinValue)
            .ThenBy(x => x.Environment.Environment, StringComparer.Ordinal)
            .Select(x => new TroutDeployment(x.Environment.Environment, x.Environment.DeployedAt, x.Release.Label))
            .FirstOrDefault();

        // Names for the assignee, the reporter, and anyone an assignee event mentions.
        var ids = new HashSet<string>(StringComparer.Ordinal);
        if (assigneeId is not null) ids.Add(assigneeId);
        if (reporterId is not null) ids.Add(reporterId);
        foreach (var e in task.Events.Where(e => e.Field == "assignee"))
        {
            if (e.OldValue is not null) ids.Add(e.OldValue);
            if (e.NewValue is not null) ids.Add(e.NewValue);
        }
        if (ids.Count > 0)
        {
            var names = ids.Select((_, i) => $"@p{i}").ToList();
            var args = ids.Select((id, i) => ($"@p{i}", (object?)id)).Append(("@appId", appId)).ToArray();
            await using var cmd = Command(conn,
                $"SELECT principal_id, display_name FROM trout_principals WHERE app_id = @appId AND principal_id IN ({string.Join(", ", names)})",
                args);
            await using var r = await cmd.ExecuteReaderAsync(ct);
            while (await r.ReadAsync(ct)) task.People[r.GetString(0)] = r.GetString(1);
        }
        task.AssigneeName = assigneeId is null ? null : task.People.GetValueOrDefault(assigneeId, assigneeId);
        task.ReporterName = reporterId is null ? null : task.People.GetValueOrDefault(reporterId, reporterId);
        return task;
    }

    // ------------------------------------------------------------ human writes --
    // The six actions the board gives people: create, comment, cancel, approve,
    // request changes, reopen. Everything else - priority, assignee, labels,
    // dates, forward movement - is the agent's, and has no SQL here to reach.
    //
    // Each of them writes its trout_task_events row in the same transaction as the
    // row it changes, with actor_type = 'human' and the principal who did it. That
    // log is how the agent sees what people did while it was away (list_changes),
    // so an action that skipped it would be invisible at the next triage.

    /// <summary>
    /// A task by its readable key, anywhere in this app. Keys are unique per board
    /// rather than per app, so a key on two boards is refused rather than guessed
    /// at - the action routes carry no board.
    /// </summary>
    public async Task<TroutTaskRef?> FindTaskByKeyAsync(string appId, string taskKey, CancellationToken ct = default)
    {
        await using var conn = await OpenAsync(ct);
        await using var cmd = Command(conn,
            "SELECT TOP (2) t.task_id, t.task_key, t.status, b.slug FROM trout_tasks t "
            + "JOIN trout_boards b ON b.board_id = t.board_id AND b.app_id = t.app_id "
            + "WHERE t.app_id = @appId AND t.task_key = @key AND t.deleted_at IS NULL",
            ("@appId", appId), ("@key", taskKey));
        await using var r = await cmd.ExecuteReaderAsync(ct);
        if (!await r.ReadAsync(ct)) return null;
        var found = new TroutTaskRef(r.GetString(0), r.GetString(1), r.GetString(2), r.GetString(3));
        return await r.ReadAsync(ct) ? null : found;
    }

    /// <summary>
    /// A task filed by a person. It lands in needs_triage - the handoff state -
    /// with no priority, no assignee and no labels, because those are the agent's
    /// to set when it picks the task up.
    /// </summary>
    public async Task<string> CreateTaskAsync(
        string appId, string boardId, string title, string? description, string reporterId, CancellationToken ct = default)
    {
        var now = DateTime.UtcNow;
        var taskId = NewId();
        await using var conn = await OpenAsync(ct);
        await using var tx = (SqlTransaction)await conn.BeginTransactionAsync(ct);

        // Minted under the same lock the agent uses, inside this transaction, so a
        // failed insert does not burn a key and two filings cannot share one.
        string prefix;
        int seq;
        await using (var read = Command(conn, tx,
            "SELECT key_prefix, next_key_seq FROM trout_boards WITH (UPDLOCK, ROWLOCK) "
            + "WHERE app_id = @appId AND board_id = @boardId",
            ("@appId", appId), ("@boardId", boardId)))
        await using (var r = await read.ExecuteReaderAsync(ct))
        {
            if (!await r.ReadAsync(ct)) throw new InvalidOperationException($"No board {boardId} in this app.");
            prefix = r.GetString(0);
            seq = r.GetInt32(1);
        }
        await using (var bump = Command(conn, tx,
            "UPDATE trout_boards SET next_key_seq = next_key_seq + 1, updated_at = @now "
            + "WHERE app_id = @appId AND board_id = @boardId",
            ("@appId", appId), ("@boardId", boardId), ("@now", now)))
        {
            await bump.ExecuteNonQueryAsync(ct);
        }

        var taskKey = $"{prefix}-{seq}";
        await using (var insert = Command(conn, tx,
            "INSERT INTO trout_tasks (task_id, app_id, board_id, task_key, title, description, status, "
            + "priority, reporter_id, sort_order, created_at, updated_at) "
            + "VALUES (@taskId, @appId, @boardId, @key, @title, @description, @status, 'none', "
            + "@reporter, @sort, @now, @now)",
            ("@taskId", taskId), ("@appId", appId), ("@boardId", boardId), ("@key", taskKey),
            ("@title", title), ("@description", description), ("@status", TroutStatuses.NeedsTriage),
            ("@reporter", reporterId),
            // Epoch milliseconds, as the agent's createTask does, so new work sorts after old.
            ("@sort", (double)new DateTimeOffset(now, TimeSpan.Zero).ToUnixTimeMilliseconds()),
            ("@now", now)))
        {
            await insert.ExecuteNonQueryAsync(ct);
        }
        await WriteEventAsync(conn, tx, appId, taskId, reporterId, "created", null, TroutStatuses.NeedsTriage, now, ct);

        await tx.CommitAsync(ct);
        return taskKey;
    }

    /// <summary>
    /// A comment, and the matching event so the agent's triage feed sees it. The
    /// task row is not touched: updated_at tracks changes to the task itself, and
    /// a comment is allowed even on a row whose status this build cannot read -
    /// commenting is how someone asks for what the board will not let them do.
    /// </summary>
    public async Task<string> AddCommentAsync(
        string appId, string taskId, string authorId, string body, CancellationToken ct = default)
    {
        var now = DateTime.UtcNow;
        var commentId = NewId();
        await using var conn = await OpenAsync(ct);
        await using var tx = (SqlTransaction)await conn.BeginTransactionAsync(ct);
        await InsertCommentAsync(conn, tx, appId, taskId, authorId, body, now, commentId, ct);
        await tx.CommitAsync(ct);
        return commentId;
    }

    /// <summary>
    /// Cancel, approve, request changes and reopen, which are all one status change
    /// plus, usually, a comment saying why.
    ///
    /// The status is re-read under an update lock inside the transaction and
    /// checked against <paramref name="allowedFrom"/>, so a task the agent moved
    /// while the page was open is not approved out from under it. Returns the
    /// status actually found when it no longer qualifies, and null when it did.
    /// </summary>
    public async Task<string?> ChangeStatusAsync(
        string appId, string taskId, IReadOnlyList<string> allowedFrom, string toStatus,
        string actorId, string? comment, CancellationToken ct = default)
    {
        var now = DateTime.UtcNow;
        await using var conn = await OpenAsync(ct);
        await using var tx = (SqlTransaction)await conn.BeginTransactionAsync(ct);

        string from;
        await using (var read = Command(conn, tx,
            "SELECT status, started_at FROM trout_tasks WITH (UPDLOCK, ROWLOCK) "
            + "WHERE app_id = @appId AND task_id = @taskId AND deleted_at IS NULL",
            ("@appId", appId), ("@taskId", taskId)))
        await using (var r = await read.ExecuteReaderAsync(ct))
        {
            if (!await r.ReadAsync(ct)) return "missing";
            from = r.GetString(0);
        }
        if (from == toStatus || !allowedFrom.Contains(from, StringComparer.Ordinal))
        {
            await tx.RollbackAsync(ct);
            return from;
        }

        // Kept in step with the agent's moveTask: entering in_progress stamps
        // started_at once, entering a closed status stamps completed_at, and
        // leaving one clears it, so reopened work does not read as still finished.
        var sets = "status = @status, updated_at = @now";
        if (toStatus == TroutStatuses.InProgress) sets += ", started_at = COALESCE(started_at, @now)";
        if (TroutStatuses.Closed.Contains(toStatus)) sets += ", completed_at = @now";
        else if (TroutStatuses.Closed.Contains(from)) sets += ", completed_at = NULL";

        await using (var update = Command(conn, tx,
            $"UPDATE trout_tasks SET {sets} WHERE app_id = @appId AND task_id = @taskId",
            ("@appId", appId), ("@taskId", taskId), ("@status", toStatus), ("@now", now)))
        {
            await update.ExecuteNonQueryAsync(ct);
        }
        await WriteEventAsync(conn, tx, appId, taskId, actorId, "status", from, toStatus, now, ct);
        if (!string.IsNullOrWhiteSpace(comment))
        {
            await InsertCommentAsync(conn, tx, appId, taskId, actorId, comment!, now, NewId(), ct);
        }

        await tx.CommitAsync(ct);
        return null;
    }

    // ------------------------------------------------------------ attachments --
    // Metadata and bytes are two rows on purpose: listing a task's attachments must
    // never drag megabytes through the query, and moving to blob storage later is
    // then writing the content rows out and flipping storage_kind, with no schema
    // change and no API change.

    /// <summary>
    /// A file, as two rows and an event in one transaction. The declared content
    /// type is stored as posted and trusted by nothing: what a download is served
    /// as is decided at read time by <see cref="TroutAttachments.ServeAs"/>.
    /// </summary>
    public async Task<string> AddAttachmentAsync(
        string appId, string taskId, string filename, string contentType, byte[] content,
        string uploaderId, CancellationToken ct = default)
    {
        var now = DateTime.UtcNow;
        var attachmentId = NewId();
        var name = Truncate(TroutAttachments.SafeFilename(filename), 255)!;

        await using var conn = await OpenAsync(ct);
        await using var tx = (SqlTransaction)await conn.BeginTransactionAsync(ct);

        await using (var meta = Command(conn, tx,
            "INSERT INTO trout_attachments (attachment_id, app_id, task_id, filename, content_type, "
            + "size_bytes, storage_kind, uploaded_by, uploaded_at) "
            + "VALUES (@id, @appId, @taskId, @name, @type, @size, 'db', @by, @now)",
            ("@id", attachmentId), ("@appId", appId), ("@taskId", taskId), ("@name", name),
            ("@type", Truncate(TroutAttachments.Normalise(contentType), 127)),
            ("@size", (long)content.Length), ("@by", uploaderId), ("@now", now)))
        {
            await meta.ExecuteNonQueryAsync(ct);
        }

        await using (var bytes = Command(conn, tx,
            "INSERT INTO trout_attachment_content (attachment_id, content) VALUES (@id, @content)",
            ("@id", attachmentId), ("@content", content)))
        {
            // AddWithValue sizes a byte[] parameter by its length, and VARBINARY caps
            // at 8000; VARBINARY(MAX) is Size = -1.
            bytes.Parameters["@content"].SqlDbType = System.Data.SqlDbType.VarBinary;
            bytes.Parameters["@content"].Size = -1;
            await bytes.ExecuteNonQueryAsync(ct);
        }

        await WriteEventAsync(conn, tx, appId, taskId, uploaderId, "attachment", null, name, now, ct);
        await tx.CommitAsync(ct);
        return attachmentId;
    }

    /// <summary>
    /// An attachment's metadata, with the board it hangs off, so a download can be
    /// checked against that board's visibility policy before any bytes are read.
    /// </summary>
    public async Task<TroutAttachmentRef?> FindAttachmentAsync(string appId, string attachmentId, CancellationToken ct = default)
    {
        await using var conn = await OpenAsync(ct);
        await using var cmd = Command(conn,
            "SELECT a.attachment_id, a.task_id, a.filename, a.content_type, a.size_bytes, a.uploaded_by, "
            + "t.task_key, b.slug, b.visibility_policy, a.deleted_at "
            + "FROM trout_attachments a "
            + "JOIN trout_tasks t ON t.task_id = a.task_id AND t.app_id = a.app_id "
            + "JOIN trout_boards b ON b.board_id = t.board_id AND b.app_id = t.app_id "
            // Removed attachments come back too, carrying deleted_at: a second click on
            // a Remove button should say the file has gone, not 404 the whole page.
            + "WHERE a.app_id = @appId AND a.attachment_id = @id AND t.deleted_at IS NULL",
            ("@appId", appId), ("@id", attachmentId));
        await using var r = await cmd.ExecuteReaderAsync(ct);
        if (!await r.ReadAsync(ct)) return null;
        return new TroutAttachmentRef(
            r.GetString(0), r.GetString(1), r.GetString(2), r.GetString(3), r.GetInt64(4),
            NullableString(r, 5), r.GetString(6), r.GetString(7), NullableString(r, 8), NullableUtc(r, 9));
    }

    /// <summary>
    /// The bytes, handed to <paramref name="sink"/> as a stream still being read
    /// from the server - sequential access, so a file is never materialised as an
    /// array on the way out. False when the content row has gone.
    /// </summary>
    public async Task<bool> ReadAttachmentAsync(
        string appId, string attachmentId, Func<TroutAttachmentFile, Task> sink, CancellationToken ct = default)
    {
        await using var conn = await OpenAsync(ct);
        await using var cmd = Command(conn,
            "SELECT a.filename, a.content_type, a.size_bytes, c.content "
            + "FROM trout_attachments a JOIN trout_attachment_content c ON c.attachment_id = a.attachment_id "
            + "WHERE a.app_id = @appId AND a.attachment_id = @id AND a.deleted_at IS NULL",
            ("@appId", appId), ("@id", attachmentId));
        // The columns are read in order, which is what sequential access requires.
        await using var r = await cmd.ExecuteReaderAsync(System.Data.CommandBehavior.SequentialAccess, ct);
        if (!await r.ReadAsync(ct)) return false;
        var file = new TroutAttachmentFile(r.GetString(0), r.GetString(1), r.GetInt64(2), r.GetStream(3));
        await using (file.Content)
        {
            await sink(file);
        }
        return true;
    }

    /// <summary>
    /// Soft-deletes the metadata row and HARD-deletes the content row. That delete
    /// is the one exception to never deleting, and it exists because these bytes
    /// otherwise sit in every full backup of the shared database forever.
    ///
    /// It is also the only right the app's runtime login needs beyond SELECT,
    /// INSERT and UPDATE. Without it the whole transaction rolls back and the board
    /// names the missing grant rather than reporting a generic failure.
    /// </summary>
    public async Task<string?> DeleteAttachmentAsync(
        string appId, string attachmentId, string actorId, CancellationToken ct = default)
    {
        var now = DateTime.UtcNow;
        await using var conn = await OpenAsync(ct);
        await using var tx = (SqlTransaction)await conn.BeginTransactionAsync(ct);

        string taskId, filename;
        await using (var read = Command(conn, tx,
            "SELECT task_id, filename FROM trout_attachments WITH (UPDLOCK, ROWLOCK) "
            + "WHERE app_id = @appId AND attachment_id = @id AND deleted_at IS NULL",
            ("@appId", appId), ("@id", attachmentId)))
        await using (var r = await read.ExecuteReaderAsync(ct))
        {
            if (!await r.ReadAsync(ct)) return "missing";
            taskId = r.GetString(0);
            filename = r.GetString(1);
        }

        await using (var update = Command(conn, tx,
            "UPDATE trout_attachments SET deleted_at = @now WHERE app_id = @appId AND attachment_id = @id",
            ("@appId", appId), ("@id", attachmentId), ("@now", now)))
        {
            await update.ExecuteNonQueryAsync(ct);
        }

        try
        {
            await using var drop = Command(conn, tx,
                "DELETE FROM trout_attachment_content WHERE attachment_id = @id", ("@id", attachmentId));
            await drop.ExecuteNonQueryAsync(ct);
        }
        catch (SqlException e) when (IsPermissionDenied(e))
        {
            throw new TroutPermissionException(
                "Removing an attachment deletes its bytes, and this app's login has no DELETE on "
                + "trout_attachment_content. Nothing was changed. The grant it needs is "
                + "GRANT DELETE ON trout_attachment_content TO [the app's runtime login].", e);
        }

        await WriteEventAsync(conn, tx, appId, taskId, actorId, "attachment", filename, null, now, ct);
        await tx.CommitAsync(ct);
        return null;
    }

    private async Task InsertCommentAsync(
        SqlConnection conn, SqlTransaction tx, string appId, string taskId, string authorId,
        string body, DateTime now, string commentId, CancellationToken ct)
    {
        await using (var insert = Command(conn, tx,
            "INSERT INTO trout_comments (comment_id, app_id, task_id, author_principal_id, actor_type, "
            + "body, created_at, updated_at) "
            + "VALUES (@commentId, @appId, @taskId, @author, 'human', @body, @now, @now)",
            ("@commentId", commentId), ("@appId", appId), ("@taskId", taskId),
            ("@author", authorId), ("@body", body), ("@now", now)))
        {
            await insert.ExecuteNonQueryAsync(ct);
        }
        // The new value is the comment id, so the feed can fetch what was said.
        await WriteEventAsync(conn, tx, appId, taskId, authorId, "comment", null, commentId, now, ct);
    }

    private static async Task WriteEventAsync(
        SqlConnection conn, SqlTransaction tx, string appId, string taskId, string? actorId,
        string field, string? oldValue, string? newValue, DateTime now, CancellationToken ct)
    {
        await using var cmd = Command(conn, tx,
            "INSERT INTO trout_task_events (event_id, app_id, task_id, actor_principal_id, actor_type, "
            + "field, old_value, new_value, occurred_at) "
            + "VALUES (@eventId, @appId, @taskId, @actor, 'human', @field, @old, @new, @now)",
            ("@eventId", NewId()), ("@appId", appId), ("@taskId", taskId), ("@actor", actorId),
            ("@field", field), ("@old", oldValue), ("@new", newValue), ("@now", now));
        await cmd.ExecuteNonQueryAsync(ct);
    }

    // ----------------------------------------------------------------- helpers --

    private static bool IsDuplicate(SqlException e) => e.Number is 2601 or 2627;

    /// <summary>Permission denied on an object (229) or on a column (230).</summary>
    private static bool IsPermissionDenied(SqlException e) => e.Number is 229 or 230;

    private static string? Truncate(string? s, int max) => s is null ? null : s.Length <= max ? s : s[..max];

    private static string? NullableString(SqlDataReader r, int i) => r.IsDBNull(i) ? null : r.GetString(i);

    private static DateTime Utc(DateTime d) => DateTime.SpecifyKind(d, DateTimeKind.Utc);

    private static DateTime? NullableUtc(SqlDataReader r, int i) => r.IsDBNull(i) ? null : Utc(r.GetDateTime(i));
}

public sealed class TroutConfigurationException : Exception
{
    public TroutConfigurationException(string message) : base(message) { }
}

/// <summary>A right the app's runtime login has not been granted. The message names the grant.</summary>
public sealed class TroutPermissionException : Exception
{
    public TroutPermissionException(string message, Exception inner) : base(message, inner) { }
}

public sealed record TroutMeta(int SchemaVersion, string MinClientVersion);

public sealed record TroutApp(string AppId, string Slug, string Name);

public sealed record TroutBoard(string BoardId, string Slug, string Name, string KeyPrefix, string? VisibilityPolicy);

/// <summary>Enough of a task to act on it: the action routes carry a key, not a board.</summary>
public sealed record TroutTaskRef(string TaskId, string TaskKey, string Status, string BoardSlug);

public sealed record TroutLabel(string Name, string? Colour);

public sealed record TroutBoardContents(IReadOnlyList<TroutTaskCard> Cards, IReadOnlyDictionary<string, int> Counts);

public class TroutTaskCard
{
    public string TaskId { get; set; } = "";
    public string TaskKey { get; set; } = "";
    public string Title { get; set; } = "";
    /// <summary>Raw: may be a value this build does not recognise.</summary>
    public string Status { get; set; } = "";
    /// <summary>Raw: may be a value this build does not recognise.</summary>
    public string Priority { get; set; } = "";
    public string? AssigneeName { get; set; }
    public DateTime? DueAt { get; set; }
    public DateTime UpdatedAt { get; set; }
    public DateTime? CompletedAt { get; set; }
    public double SortOrder { get; set; }
    public List<TroutLabel> Labels { get; set; } = new();

    /// <summary>
    /// Where this work has got to, derived from the releases containing it and
    /// never stored. Null until something ships it.
    /// </summary>
    public TroutDeployment? Deployment { get; set; }
}

public sealed class TroutTaskDetail : TroutTaskCard
{
    public string? Description { get; set; }
    public string? ReporterName { get; set; }
    public DateTime? StartedAt { get; set; }
    public DateTime CreatedAt { get; set; }
    public List<TroutComment> Comments { get; } = new();
    public List<TroutEvent> Events { get; } = new();
    public List<TroutAttachmentInfo> Attachments { get; } = new();
    public List<TroutLink> Links { get; } = new();
    /// <summary>The releases this task is in, newest first. Deployment is derived from them.</summary>
    public List<TroutRelease> Releases { get; } = new();
    /// <summary>principal_id to display name, for rendering assignee events.</summary>
    public Dictionary<string, string> People { get; } = new(StringComparer.Ordinal);
}

public sealed record TroutComment(string CommentId, string? ParentCommentId, string ActorType, string? AuthorName, string Body, DateTime CreatedAt);

public sealed record TroutEvent(string ActorType, string? ActorName, string Field, string? OldValue, string? NewValue, DateTime OccurredAt);

public sealed record TroutAttachmentInfo(
    string AttachmentId, string Filename, string ContentType, long SizeBytes,
    DateTime UploadedAt, string? UploadedByName, string? UploadedById);

/// <summary>An attachment and where it hangs, resolved before any bytes are read.</summary>
public sealed record TroutAttachmentRef(
    string AttachmentId, string TaskId, string Filename, string ContentType, long SizeBytes,
    string? UploadedById, string TaskKey, string BoardSlug, string? VisibilityPolicy, DateTime? DeletedAt);

/// <summary>An open attachment: its stream is still being read from the server.</summary>
public sealed record TroutAttachmentFile(string Filename, string ContentType, long SizeBytes, System.IO.Stream Content);

public sealed record TroutLink(string LinkType, string Direction, string RelatedKey, string RelatedTitle);

/// <summary>
/// A batch of tasks that shipped together. The environments are where it has got
/// to, in pipeline order.
/// </summary>
public sealed record TroutRelease(string ReleaseId, string Label, DateTime CreatedAt)
{
    public List<TroutReleaseEnvironment> Environments { get; } = new();
}

/// <summary>
/// One environment a release has reached, or is on its way to.
/// <paramref name="PipelineRank"/> is how far along the pipeline it is, written by
/// whoever knew the pipeline; the badge takes the highest.
/// </summary>
public sealed record TroutReleaseEnvironment(string Environment, string Status, int PipelineRank, DateTime? DeployedAt);

/// <summary>
/// A task's deployment state: the furthest environment it has reached, and the
/// release that took it there. Derived at read time, stored nowhere, so it cannot
/// drift out of step with what actually shipped.
/// </summary>
public sealed record TroutDeployment(string Environment, DateTime? DeployedAt, string ReleaseLabel);
